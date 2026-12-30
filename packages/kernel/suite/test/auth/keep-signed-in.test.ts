import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import {
  type AuthService,
  base32Decode,
  createAuthService,
  hotp,
  openSqliteDb,
  type SqlKeyValueStore,
  totpStep,
} from '#auth'
import { createConfigLoader } from '@haraka/config/schema'
import { clockServiceRef, kvServiceRef, ServiceRegistry } from 'haraka/core'
import { testLog } from './support.ts'

// "Keep me signed in" against the real auth service: its config, its SQL KV on a database file, an injected clock.
const DAY = 86_400_000
const BASE = 'https://mail.example.com'
const START = 1_800_000_000_000
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-keep-signed-in-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

interface Harness {
  readonly svc: AuthService
  readonly cwd: string
  clock: { now: number }
  signIn(remember?: boolean | 'on' | 'false'): Promise<{ res: Response; cookie: string }>
  /** The status of an API request carrying the cookie. */
  status(cookie: string): Promise<number>
  /** The `expires_at` of a session's KV row, read from the database file by another connection. */
  expiresAt(cookie: string): Promise<number | null>
  restart(): Promise<void>
  close(): Promise<void>
}

const fast = { scrypt_cost: 10, scram_iterations: 4096 }

async function boot(
  web: Record<string, unknown> = {},
  kv: Record<string, unknown> = {},
  clock = { now: START },
  cwd = fs.mkdtempSync(path.join(tmp, 'svc-')),
): Promise<Harness> {
  const open = async (): Promise<AuthService> => {
    const { log } = testLog()
    const services = new ServiceRegistry()
    services.provide(clockServiceRef, { now: () => clock.now, monotonic: () => clock.now })
    const config = createConfigLoader(
      {
        kind: 'objects',
        objects: {
          auth: {
            main: fast,
            kv,
            web,
            bootstrap: { operator: 'alice@example.com', password: 'pencil-pencil' },
          },
        },
        env: false,
      },
      log,
    )
    const svc = await createAuthService({ config, log, services }, { cwd })
    await svc.start()
    return svc
  }
  let svc = await open()
  const h: Harness = {
    get svc() {
      return svc
    },
    cwd,
    clock,
    async signIn(remember) {
      const res = await svc.webAuth.handle(
        new Request(`${BASE}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE },
          body: JSON.stringify({
            username: 'alice@example.com',
            password: 'pencil-pencil',
            ...(remember === undefined ? {} : { remember }),
          }),
        }),
        undefined,
        { ip: '198.51.100.7', secure: true },
      )
      assert.equal(res.status, 200)
      return { res, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] as string }
    },
    async status(cookie) {
      const res = await svc.webAuth.handle(new Request(`${BASE}/auth/session`, { headers: { cookie } }))
      return res.status
    },
    async expiresAt(cookie) {
      const db = openSqliteDb(path.join(cwd, 'data', 'directory.sqlite'))
      try {
        const token = cookie.slice(cookie.indexOf('=') + 1)
        const key = `auth:session:${createHash('sha256').update(token).digest('hex')}`
        const [row] = await db.all('SELECT expires_at FROM kv WHERE key = $1', [key])
        return row ? Number(row.expires_at) : null
      } finally {
        await db.close()
      }
    },
    async restart() {
      await svc.close()
      svc = await open()
    },
    close: () => svc.close(),
  }
  return h
}

/** Uses the session every `stepDays` until `untilDay`. */
async function useEvery(h: Harness, cookie: string, stepDays: number, untilDay: number): Promise<void> {
  for (let day = stepDays; day <= untilDay; day += stepDays) {
    h.clock.now = START + day * DAY
    assert.equal(await h.status(cookie), 200, `day ${day}`)
  }
}

const sweep = (h: Harness) => {
  const kv = h.svc.provides.find((p) => p.ref === kvServiceRef)
  assert.ok(kv)
  return (kv.impl as SqlKeyValueStore).sweep()
}

describe('lifetimes follow the injected clock', () => {
  test('a remembered session used every 10 days lasts 170 days and ends at remember_absolute', async () => {
    const h = await boot()
    const { cookie } = await h.signIn(true)
    for (let day = 10; day <= 170; day += 10) {
      h.clock.now = START + day * DAY
      await sweep(h)
      assert.equal(await h.status(cookie), 200, `day ${day}`)
    }
    h.clock.now = START + 180 * DAY - 1000
    assert.equal(await h.status(cookie), 200, 'one second before remember_absolute')
    h.clock.now = START + 180 * DAY + 1000
    await sweep(h)
    assert.equal(await h.status(cookie), 401, 'one second after remember_absolute')
    await h.close()
  })

  test('a remembered session unused for remember_idle + 1 s ends; at remember_idle - 1 s it lives', async () => {
    const h = await boot()
    const idle = (await h.signIn(true)).cookie
    const nearly = (await h.signIn(true)).cookie
    h.clock.now = START + 30 * DAY - 1000
    assert.equal(await h.status(nearly), 200)
    h.clock.now = START + 30 * DAY + 1000
    assert.equal(await h.status(idle), 401)
    await h.close()
  })

  test('a session that did not tick ends 8 h + 1 s unused; at 8 h - 1 s it lives', async () => {
    const h = await boot()
    const gone = (await h.signIn(false)).cookie
    const lives = (await h.signIn()).cookie
    h.clock.now = START + 8 * 3_600_000 - 1000
    assert.equal(await h.status(lives), 200)
    h.clock.now = START + 8 * 3_600_000 + 1000
    assert.equal(await h.status(gone), 401)
    await h.close()
  })

  test('a session that did not tick ends at absolute even when used every hour', async () => {
    const h = await boot()
    const { cookie } = await h.signIn(false)
    for (let hour = 1; hour < 30 * 24; hour++) {
      h.clock.now = START + hour * 3_600_000
      assert.equal(await h.status(cookie), 200, `hour ${hour}`)
    }
    h.clock.now = START + 30 * DAY + 1000
    assert.equal(await h.status(cookie), 401)
    await h.close()
  })

  test('use extends the stored KV expiry, not just the answer', async () => {
    const h = await boot()
    const { cookie } = await h.signIn(true)
    const before = await h.expiresAt(cookie)
    assert.equal(before, START + 30 * DAY)
    h.clock.now = START + 12 * 3_600_000
    assert.equal(await h.status(cookie), 200)
    assert.equal(await h.expiresAt(cookie), START + 12 * 3_600_000 + 30 * DAY)
    h.clock.now = START + 12 * 3_600_000 + 10 * 60_000
    assert.equal(await h.status(cookie), 200)
    assert.equal(
      await h.expiresAt(cookie),
      START + 12 * 3_600_000 + 30 * DAY,
      'a use within the hour is not a KV write',
    )
    await h.close()
  })

  test('the stored expiry never passes the absolute end', async () => {
    const h = await boot()
    const { cookie } = await h.signIn(true)
    await useEvery(h, cookie, 10, 170)
    assert.equal(await h.expiresAt(cookie), START + 180 * DAY)
    await h.close()
  })

  test('/auth/session reports when the session ends if it is not used again', async () => {
    const h = await boot()
    const { cookie } = await h.signIn(true)
    const ends = async () =>
      (
        (await (await h.svc.webAuth.handle(new Request(`${BASE}/auth/session`, { headers: { cookie } }))).json()) as {
          expiresAt: number
        }
      ).expiresAt
    assert.equal(await ends(), START + 30 * DAY)
    await useEvery(h, cookie, 20, 100)
    assert.equal(await ends(), START + 130 * DAY)
    await useEvery(h, cookie, 10, 170)
    assert.equal(await ends(), START + 180 * DAY, 'capped at remember_absolute')
    const plain = (await h.signIn(false)).cookie
    assert.equal(
      (
        (await (
          await h.svc.webAuth.handle(new Request(`${BASE}/auth/session`, { headers: { cookie: plain } }))
        ).json()) as {
          expiresAt: number
        }
      ).expiresAt,
      START + 170 * DAY + 8 * 3_600_000,
    )
    await h.close()
  })

  test('remember_idle and remember_absolute come from auth.ini; idle and absolute stay for unticked sessions', async () => {
    const h = await boot({ idle: '1h', absolute: '2h', remember_idle: '3h', remember_absolute: '5h' })
    const a = (await h.signIn(true)).cookie
    const b = (await h.signIn(false)).cookie
    h.clock.now = START + 90 * 60_000
    assert.equal(await h.status(a), 200)
    assert.equal(await h.status(b), 401)
    h.clock.now = START + 4 * 3_600_000
    assert.equal(await h.status(a), 200)
    h.clock.now = START + 5 * 3_600_000 + 1000
    assert.equal(await h.status(a), 401)
    await h.close()
  })
})

describe('restart', () => {
  test('a remembered session survives a server restart on the SQL KV and keeps its clock', async () => {
    const h = await boot()
    const { cookie } = await h.signIn(true)
    h.clock.now = START + 20 * DAY
    assert.equal(await h.status(cookie), 200)
    await h.restart()
    assert.equal(await h.status(cookie), 200)
    h.clock.now = START + 49 * DAY
    assert.equal(await h.status(cookie), 200, 'idle counts from the use before the restart')
    h.clock.now = START + 80 * DAY
    assert.equal(await h.status(cookie), 401)
    await h.close()
  })

  test('with the memory KV a restart ends every session', async () => {
    const h = await boot({}, { backend: 'memory' })
    const { cookie } = await h.signIn(true)
    assert.equal(await h.status(cookie), 200)
    await h.restart()
    assert.equal(await h.status(cookie), 401)
    await h.close()
  })
})

describe('the cookie', () => {
  const attributes = (res: Response) => (res.headers.get('set-cookie') ?? '').split('; ')

  test('a ticked box sets a persistent cookie as long as remember_absolute', async () => {
    const h = await boot()
    const { res } = await h.signIn(true)
    const [pair, ...rest] = attributes(res)
    assert.match(pair as string, /^__Host-haraka_session=hks_[A-Za-z0-9_-]{43}$/)
    assert.deepEqual(rest, ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict', `Max-Age=${180 * 86_400}`])
    await h.close()
  })

  test('an unticked box, or none sent, sets a cookie that ends with the browser', async () => {
    const h = await boot()
    for (const remember of [false, undefined, 'false' as const]) {
      const [, ...rest] = attributes((await h.signIn(remember)).res)
      assert.deepEqual(rest, ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict'], String(remember))
    }
    await h.close()
  })

  test('the cookie keeps the __Host- rules: Secure, Path=/, no Domain', async () => {
    const h = await boot()
    for (const remember of [true, false]) {
      const header = (await h.signIn(remember)).res.headers.get('set-cookie') as string
      assert.match(header, /^__Host-/)
      assert.match(header, /; Secure/)
      assert.match(header, /; Path=\//)
      assert.doesNotMatch(header, /Domain=/i)
      assert.doesNotMatch(header, /Expires=/i)
    }
    await h.close()
  })

  test('an HTML form sends the ticked box as `on`', async () => {
    const h = await boot()
    const form = (extra: string) =>
      h.svc.webAuth.handle(
        new Request(`${BASE}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE },
          body: `username=alice%40example.com&password=pencil-pencil${extra}`,
        }),
      )
    assert.match((await form('&remember=on')).headers.get('set-cookie') as string, /Max-Age=15552000$/)
    assert.doesNotMatch((await form('')).headers.get('set-cookie') as string, /Max-Age/)
    await h.close()
  })

  test('a remember that is neither true nor false is refused', async () => {
    const h = await boot()
    const res = await h.svc.webAuth.handle(
      new Request(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ username: 'alice@example.com', password: 'pencil-pencil', remember: 'maybe' }),
      }),
    )
    assert.equal(res.status, 400)
    await h.close()
  })

  test('a password change re-sets the cookie with the time that is left, not a fresh remember_absolute', async () => {
    const h = await boot()
    const { cookie, res } = await h.signIn(true)
    const csrf = ((await res.json()) as { csrfToken: string }).csrfToken
    await useEvery(h, cookie, 20, 100)
    const changed = await h.svc.webAuth.handle(
      new Request(`${BASE}/auth/password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE, cookie, 'x-csrf-token': csrf },
        body: JSON.stringify({ current: 'pencil-pencil', new: 'a-longer-new-password' }),
      }),
    )
    assert.equal(changed.status, 200)
    assert.match(changed.headers.get('set-cookie') as string, new RegExp(`Max-Age=${80 * 86_400}$`))
    await h.close()
  })

  test('the OAuth sign-in page posts no `remember`: its cookie ends with the browser', async () => {
    const h = await boot()
    const res = await h.svc.webAuth.handle(
      new Request(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ username: 'alice@example.com', password: 'pencil-pencil' }),
      }),
    )
    assert.doesNotMatch(res.headers.get('set-cookie') as string, /Max-Age/)
    await h.close()
  })
})

describe('what carries the choice, and what makes no session', () => {
  const post = (h: Harness, route: string, body: unknown, headers: Record<string, string> = {}) =>
    h.svc.webAuth.handle(
      new Request(`${BASE}/auth${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE, ...headers },
        body: JSON.stringify(body),
      }),
      undefined,
      { ip: '198.51.100.7', secure: true },
    )

  test('a TOTP account: the first step makes no session; the step with the code carries the choice', async () => {
    const h = await boot()
    const first = await h.signIn(false)
    const csrf = ((await first.res.json()) as { csrfToken: string }).csrfToken
    const headers = { cookie: first.cookie, 'x-csrf-token': csrf }
    const secret = ((await (await post(h, '/totp/setup', {}, headers)).json()) as { secret: string }).secret
    const code = () => hotp(base32Decode(secret) as Buffer, totpStep(h.clock.now))
    assert.equal((await post(h, '/totp/confirm', { code: code() }, headers)).status, 204)
    const principal = (await h.svc.directory.lookup('alice@example.com'))?.id as never
    const before = (await h.svc.webAuth.sessions.list(principal)).length
    const needs = await post(h, '/login', { username: 'alice@example.com', password: 'pencil-pencil', remember: true })
    assert.equal(needs.status, 401)
    assert.equal(needs.headers.get('set-cookie'), null)
    assert.equal((await h.svc.webAuth.sessions.list(principal)).length, before, 'no session before the code')
    h.clock.now += 30_000
    const ok = await post(h, '/login', {
      username: 'alice@example.com',
      password: 'pencil-pencil',
      totp: code(),
      remember: true,
    })
    assert.equal(ok.status, 200)
    assert.match(ok.headers.get('set-cookie') as string, /; Max-Age=15552000$/)
    h.clock.now += 30_000
    const plain = await post(h, '/login', {
      username: 'alice@example.com',
      password: 'pencil-pencil',
      totp: code(),
      remember: false,
    })
    assert.doesNotMatch(plain.headers.get('set-cookie') as string, /Max-Age/)
    await h.close()
  })

  test('HTTP Basic, with the password or an app password, makes no session; /auth/token makes a bearer one', async () => {
    const h = await boot()
    const principal = (await h.svc.directory.lookup('alice@example.com'))?.id as never
    const app = (await h.svc.directory.admin?.createAppPassword(principal, 'phone', ['http'])) as { secret: string }
    const basic = (secret: string) => `Basic ${Buffer.from(`alice@example.com:${secret}`).toString('base64')}`
    for (let i = 0; i < 30; i++)
      for (const secret of ['pencil-pencil', app.secret]) {
        const verified = await h.svc.webAuth.verifyRequest(
          new Request(`${BASE}/jmap/session`, { headers: { authorization: basic(secret) } }),
          { ip: '198.51.100.7', secure: true },
          undefined,
          { appPasswords: true },
        )
        assert.equal(verified.ok, true)
      }
    assert.equal((await h.svc.webAuth.sessions.list(principal)).length, 0)
    const token = await post(h, '/token', { username: 'alice@example.com', password: app.secret, remember: true })
    assert.equal(token.status, 200)
    assert.equal(token.headers.get('set-cookie'), null)
    const [only, ...none] = await h.svc.webAuth.sessions.list(principal)
    assert.equal(only?.session.kind, 'bearer')
    assert.equal(only?.session.remember, true)
    assert.equal(none.length, 0)
    await h.close()
  })
})

describe('bearer tokens from /auth/token', () => {
  const HOUR = 3_600_000
  const credentials = { username: 'alice@example.com', password: 'pencil-pencil' }
  interface Answer {
    access_token: string
    expires_in: number
    expiresAt: number
  }
  const token = async (h: Harness, extra: object = {}): Promise<Answer> => {
    const res = await h.svc.webAuth.handle(
      new Request(`${BASE}/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...credentials, ...extra }),
      }),
      undefined,
      { ip: '198.51.100.7', secure: true },
    )
    assert.equal(res.status, 200)
    return (await res.json()) as Answer
  }
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` })
  const session = async (h: Harness, t: string) =>
    h.svc.webAuth.handle(new Request(`${BASE}/auth/session`, { headers: bearer(t) }))

  test('expires_in is the idle window, the moment /auth/session reports', async () => {
    const h = await boot()
    const t = await token(h)
    assert.equal(t.expires_in, 8 * 3600)
    assert.equal(t.expiresAt, START + 8 * HOUR)
    await h.close()
  })

  test('near the absolute cap expires_in is what is left of it', async () => {
    const h = await boot()
    const t = await token(h)
    for (let at = 6; at <= 29 * 24 + 20; at += 6) {
      h.clock.now = START + at * HOUR
      assert.equal((await session(h, t.access_token)).status, 200, `hour ${at}`)
    }
    h.clock.now = START + 29 * DAY + 20 * HOUR + 3 * HOUR
    assert.equal((await session(h, t.access_token)).status, 200)
    const changed = await h.svc.webAuth.handle(
      new Request(`${BASE}/auth/password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer(t.access_token) },
        body: JSON.stringify({ current: 'pencil-pencil', new: 'a-longer-new-password' }),
      }),
      undefined,
      { ip: '198.51.100.7', secure: true },
    )
    assert.equal(changed.status, 200)
    const answer = (await changed.json()) as Answer
    assert.equal(answer.expires_in, 3600, 'the password change reports the unused end, which is the cap')
    assert.equal(answer.expiresAt, START + 30 * DAY)
    await h.close()
  })

  test('a password change reports the unused end of the session it came with', async () => {
    const h = await boot()
    const t = await token(h)
    h.clock.now = START + 3 * HOUR
    const change = (headers: Record<string, string>, next: string, current: string) =>
      h.svc.webAuth.handle(
        new Request(`${BASE}/auth/password`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ current, new: next }),
        }),
        undefined,
        { ip: '198.51.100.7', secure: true },
      )
    const answer = (await (
      await change(bearer(t.access_token), 'a-longer-new-password', 'pencil-pencil')
    ).json()) as Answer
    assert.equal(answer.expires_in, Math.floor((answer.expiresAt - h.clock.now) / 1000))
    assert.equal(answer.expires_in, 8 * 3600)
    const basic = `Basic ${Buffer.from('alice@example.com:a-longer-new-password').toString('base64')}`
    const fresh = (await (
      await change({ authorization: basic }, 'another-new-password', 'a-longer-new-password')
    ).json()) as Answer
    assert.equal(fresh.expires_in, 8 * 3600, 'a request without a session gets a new token')
    await h.close()
  })

  test('a token used every 6 hours outlives idle and dies at absolute', async () => {
    const h = await boot()
    const t = await token(h)
    for (let at = 6; at < 30 * 24; at += 6) {
      h.clock.now = START + at * HOUR
      assert.equal((await session(h, t.access_token)).status, 200, `hour ${at}`)
    }
    h.clock.now = START + 30 * DAY + 1000
    assert.equal((await session(h, t.access_token)).status, 401)
    await h.close()
  })

  test('an unused token dies after idle', async () => {
    const h = await boot()
    const t = await token(h)
    h.clock.now = START + 8 * HOUR + 1000
    assert.equal((await session(h, t.access_token)).status, 401)
    await h.close()
  })

  test('remember: true gives the remember lifetimes; without it nothing changes', async () => {
    const h = await boot()
    const kept = await token(h, { remember: true })
    assert.equal(kept.expires_in, 30 * 86_400)
    assert.equal(kept.expiresAt, START + 30 * DAY)
    const plain = await token(h)
    assert.equal(plain.expires_in, 8 * 3600)
    assert.equal((await token(h, { remember: false })).expires_in, 8 * 3600)
    h.clock.now = START + 10 * DAY
    assert.equal((await session(h, kept.access_token)).status, 200)
    assert.equal((await session(h, plain.access_token)).status, 401)
    await h.close()
  })

  test('a remembered token ends at remember_absolute; a remember that is no boolean is refused', async () => {
    const h = await boot({ remember_idle: '2d', remember_absolute: '5d' })
    const kept = await token(h, { remember: true })
    assert.equal(kept.expires_in, 2 * 86_400)
    for (const day of [1.5, 3, 4.5]) {
      h.clock.now = START + day * DAY
      assert.equal((await session(h, kept.access_token)).status, 200, `day ${day}`)
    }
    assert.equal(
      ((await (await session(h, kept.access_token)).json()) as { expiresAt: number }).expiresAt,
      START + 5 * DAY,
    )
    h.clock.now = START + 5 * DAY + 1000
    assert.equal((await session(h, kept.access_token)).status, 401)
    const res = await h.svc.webAuth.handle(
      new Request(`${BASE}/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...credentials, remember: 'maybe' }),
      }),
    )
    assert.equal(res.status, 400)
    await h.close()
  })
})
