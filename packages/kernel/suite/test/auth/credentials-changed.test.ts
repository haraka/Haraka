import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  AdminApi,
  base32Decode,
  Credentials,
  createSaslService,
  hotp,
  type Principal,
  SessionStore,
  SqlKeyValueStore,
  totpStep,
  WebAuth,
} from '#auth'
import type { AuthIdentity, PrincipalId } from 'haraka/core'
import { authenticator, ctx, fixture, testLog } from './support.ts'

// Every credential change goes through `Credentials.changed`, which ends what the old credentials opened
// (web sessions but the one that made the change, OAuth grants, protocol logins) and keeps app passwords. One world
// per site; each site that holds credentials is a test here.
const ORIGIN = 'https://mail.example.com'
const PEER = { ip: '192.0.2.1', secure: true }

async function world() {
  let now = 1_800_000_000_000
  const f = await fixture()
  const kv = new SqlKeyValueStore(f.db)
  const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000, now: () => now })
  const { auth, records } = authenticator(f.dir, {
    tokens: [sessions.verifier()],
    generation: (p, s) => sessions.generation(p, s),
  })
  const notices: { principal: PrincipalId; appPasswordsRevoked: boolean }[] = []
  const credentials = new Credentials({
    sessions,
    directory: f.dir,
    log: auth.log(),
    notifyPassword: async (principal, notice) => void notices.push({ principal, ...notice }),
  })
  const web = new WebAuth({ authenticator: auth, sessions, credentials, kv, cookieMaxAgeSeconds: 3600, now: () => now })
  const api = new AdminApi({ directory: f.dir, webAuth: web })
  const sasl = createSaslService({ authenticator: auth, mechanisms: [] })
  const root = await f.dir.admin.upsertPrincipal({
    kind: 'individual',
    name: 'root',
    tenant: null,
    account: null,
    emails: ['root@example.com'],
    disabled: false,
    roles: ['operator'],
  })
  await f.dir.admin.setPassword(root.id, 'root-password')
  const app = await f.dir.admin.createAppPassword(f.alice.id, 'phone', [])
  const request = (token: string | null, method: string, path: string, body?: unknown, basic?: string) =>
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        origin: ORIGIN,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(basic ? { authorization: `Basic ${Buffer.from(basic).toString('base64')}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  let secret: string | null = null
  const w = {
    f,
    web,
    notices,
    sessions,
    records,
    alice: f.alice.id,
    app,
    /** A bearer session from /auth/token (the TOTP code when enrolled, a fresh step each time). */
    async login(username: string, password: string): Promise<string> {
      now += 30_000
      const code = secret ? hotp(base32Decode(secret) as Buffer, totpStep(now)) : undefined
      const res = await web.handle(
        request(null, 'POST', '/auth/token', { username, password, ...(code ? { totp: code } : {}) }),
        undefined,
        PEER,
      )
      assert.equal(res.status, 200, `login ${username}`)
      return ((await res.json()) as { access_token: string }).access_token
    },
    async alive(token: string): Promise<boolean> {
      return (await web.verifyRequest(request(token, 'GET', '/jmap/session'), PEER, undefined, { appPasswords: true }))
        .ok
    },
    async basic(user: string, password: string): Promise<boolean> {
      const r = request(null, 'GET', '/jmap/session', undefined, `${user}:${password}`)
      return (await web.verifyRequest(r, PEER, undefined, { appPasswords: true })).ok
    },
    /** An IMAP login's identity; `holds` asks whether it still does. */
    async imap(user: string, password: string): Promise<AuthIdentity> {
      const r = await sasl.verifyPassword(user, password, ctx())
      assert.ok(r.ok)
      return r.identity
    },
    holds: (identity: AuthIdentity) => sasl.holds?.(identity) as Promise<boolean>,
    async auth(token: string | null, method: string, path: string, body?: unknown) {
      return web.handle(request(token, method, `/auth${path}`, body), undefined, PEER)
    },
    async api(token: string, method: string, path: string, body?: unknown) {
      return api.handle(request(token, method, `/api/v1/${path}`, body), undefined, PEER)
    },
    async enrolTotp(token: string) {
      const setup = await w.auth(token, 'POST', '/totp/setup')
      secret = ((await setup.json()) as { secret: string }).secret
      now += 30_000
      return w.auth(token, 'POST', '/totp/confirm', { code: hotp(base32Decode(secret) as Buffer, totpStep(now)) })
    },
    totpCode() {
      now += 30_000
      return hotp(base32Decode(secret as string) as Buffer, totpStep(now))
    },
    rootToken: () => w.login('root', 'root-password'),
    advance(ms: number) {
      now += ms
    },
    async grantOf(principal: PrincipalId) {
      return w.sessions.generation(principal)
    },
  }
  return w
}

type World = Awaited<ReturnType<typeof world>>

/** What the change must end and keep, observed through every kind of login alice has. */
async function before(w: World) {
  return {
    self: await w.login('alice', 'pencil'),
    other: await w.login('alice', 'pencil'),
    fromApp: await w.login('alice', w.app.secret),
    imapPassword: await w.imap('alice', 'pencil'),
    imapApp: await w.imap('alice', w.app.secret),
    basicPassword: await w.basic('alice', 'pencil'),
  }
}

describe('a change of the password or second factor ends every other session; app passwords stay', () => {
  const rows: [string, (w: World, self: string) => Promise<Response>, string][] = [
    [
      'POST /auth/password',
      (w, self) => w.auth(self, 'POST', '/password', { current: 'pencil', new: 'new-pencil-1' }),
      'new-pencil-1',
    ],
    ['POST /auth/totp/confirm (enrol)', (w, self) => w.enrolTotp(self), 'pencil'],
    [
      'DELETE /api/v1/me/credentials/<passkey>',
      async (w, self) => {
        await w.f.dir.webauthn.add({
          id: 'passkey-1',
          principal: w.alice,
          publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'AAAA' },
          signCount: 0,
          createdAt: 1,
        })
        return w.api(self, 'DELETE', 'me/credentials/passkey-1')
      },
      'pencil',
    ],
  ]
  for (const [site, change, password] of rows) {
    test(site, async () => {
      const w = await world()
      const s = await before(w)
      const res = await change(w, s.self)
      assert.ok(res.status < 300, `${site}: ${res.status}`)
      assert.equal(await w.alive(s.self), true, 'the session that made the change')
      assert.equal(await w.alive(s.other), false, 'another web session')
      assert.equal(await w.holds(s.imapPassword), false, 'an IMAP login with the password')
      assert.equal(await w.holds(s.imapApp), true, 'an IMAP login with an app password')
      assert.equal(await w.alive(s.fromApp), true, 'a token made from an app password')
      assert.equal(await w.basic('alice', w.app.secret), true, 'the app password')
      if (password !== 'pencil') assert.equal(await w.basic('alice', 'pencil'), false, 'the cached Basic login')
      if (!site.includes('totp')) assert.equal(await w.holds(await w.imap('alice', password)), true, 'a new login')
      await w.f.close()
    })
  }

  test('POST /auth/totp/disable', async () => {
    const w = await world()
    const enrol = await w.login('alice', 'pencil')
    assert.equal((await w.enrolTotp(enrol)).status, 204)
    const self = await w.login('alice', 'pencil')
    const other = await w.login('alice', 'pencil')
    const res = await w.auth(self, 'POST', '/totp/disable', { code: w.totpCode() })
    assert.equal(res.status, 204)
    assert.equal(await w.alive(self), true)
    assert.equal(await w.alive(other), false)
    await w.f.close()
  })

  test('the password change answers with the same token', async () => {
    const w = await world()
    const self = await w.login('alice', 'pencil')
    const res = await w.auth(self, 'POST', '/password', { current: 'pencil', new: 'new-pencil-1' })
    assert.equal(((await res.json()) as { access_token: string }).access_token, self)
    await w.f.close()
  })
})

describe('an administrator or operator change', () => {
  const rows: [string, (w: World, root: string) => Promise<Response>][] = [
    [
      'PUT directory/principals/:id/password',
      (w, root) => w.api(root, 'PUT', `directory/principals/${w.alice}/password`, { password: 'reset-pencil-1' }),
    ],
    [
      'PATCH directory/principals/:id {disabled}',
      (w, root) => w.api(root, 'PATCH', `directory/principals/${w.alice}`, { disabled: true }),
    ],
    [
      'DELETE directory/principals/:id/credentials/<totp>',
      async (w, root) => {
        await w.f.dir.admin.setTotp(w.alice, 'JBSWY3DPEHPK3PXP')
        const totp = (await w.f.dir.credentials(w.alice)).find((c) => c.kind === 'totp')
        return w.api(root, 'DELETE', `directory/principals/${w.alice}/credentials/${totp?.id}`)
      },
    ],
    ['DELETE directory/principals/:id', (w, root) => w.api(root, 'DELETE', `directory/principals/${w.alice}`)],
  ]
  for (const [site, change] of rows) {
    test(`${site} ends every session of the account`, async () => {
      const w = await world()
      const s = await before(w)
      const root = await w.rootToken()
      const res = await change(w, root)
      assert.ok(res.status < 300, `${site}: ${res.status}`)
      assert.equal(await w.alive(s.self), false)
      assert.equal(await w.alive(s.other), false)
      assert.equal(await w.holds(s.imapPassword), false)
      assert.equal(await w.alive(root), true, "the operator's own session")
      await w.f.close()
    })
  }

  test('a password reset ends every session, keeps passkeys and tells the user', async () => {
    const w = await world()
    await w.f.dir.webauthn.add({
      id: 'passkey-1',
      principal: w.alice,
      publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'AAAA' },
      signCount: 0,
      createdAt: 1,
    })
    const s = await before(w)
    const res = await w.api(await w.rootToken(), 'PUT', `directory/principals/${w.alice}/password`, {
      password: 'reset-pencil-1',
    })
    assert.equal(res.status, 204)
    assert.equal(await w.alive(s.self), false)
    assert.equal(await w.alive(s.other), false)
    assert.ok((await w.f.dir.credentials(w.alice)).some((c) => c.id === 'passkey-1'))
    assert.deepEqual(w.notices, [{ principal: w.alice, appPasswordsRevoked: false }])
    await w.f.close()
  })

  test('an operator resetting its own password keeps its session', async () => {
    const w = await world()
    const root = await w.rootToken()
    const other = await w.rootToken()
    const p = (await w.f.dir.lookup('root')) as Principal
    const res = await w.api(root, 'PUT', `directory/principals/${p.id}/password`, { password: 'root-password-2' })
    assert.equal(res.status, 204)
    assert.equal(await w.alive(root), true)
    assert.equal(await w.alive(other), false)
    await w.f.close()
  })
})

describe('a change to your own credentials, whatever the route', () => {
  test('needs a recent sign-in or the current password; a change to another principal needs neither', async () => {
    const w = await world()
    const root = await w.rootToken()
    const self = ((await w.f.dir.lookup('root')) as Principal).id
    await w.f.dir.webauthn.add({
      id: 'root-key',
      principal: self,
      publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'AAAA' },
      signCount: 0,
      createdAt: 1,
    })
    w.advance(5 * 60_000 + 1)
    const own = (token: string) => [
      () => w.api(token, 'PUT', `directory/principals/${self}/password`, { password: 'root-password-2' }),
      () => w.api(token, 'POST', `directory/principals/${self}/app-passwords`, { name: 'laptop' }),
      () => w.api(token, 'DELETE', `directory/principals/${self}/credentials/root-key`),
      () => w.api(token, 'POST', 'me/app-passwords', { name: 'phone' }),
      () => w.api(token, 'DELETE', 'me/credentials/root-key'),
    ]
    for (const change of own(root)) {
      const res = await change()
      assert.equal(res.status, 403)
      assert.equal(((await res.json()) as { type: string }).type, 'reauth-required')
    }
    // the refused reset left the old password: a stale session cannot sign itself in again with one it chose
    assert.equal((await w.auth(root, 'POST', '/reauth', { password: 'root-password-2' })).status, 401)
    assert.equal(
      (await w.api(root, 'POST', `directory/principals/${w.alice}/app-passwords`, { name: 'x' })).status,
      201,
    )
    const pw = { password: 'reset-pencil-1' }
    assert.equal((await w.api(root, 'PUT', `directory/principals/${w.alice}/password`, pw)).status, 204)
    // the current password in the request is proof enough
    const changed = await w.auth(root, 'POST', '/password', { current: 'root-password', new: 'root-password-3' })
    assert.ok(changed.status < 300, String(changed.status))

    const fresh = await w.login('root', 'root-password-3')
    const statuses: number[] = []
    for (const c of own(fresh)) statuses.push((await c()).status)
    assert.deepEqual(statuses, [204, 201, 204, 201, 404])
    await w.f.close()
  })
})

describe('a password change with revokeAppPasswords', () => {
  const rows: [string, (w: World, self: string, revoke?: unknown) => Promise<Response>][] = [
    [
      'POST /auth/password',
      (w, self, revoke) =>
        w.auth(self, 'POST', '/password', { current: 'pencil', new: 'new-pencil-1', revokeAppPasswords: revoke }),
    ],
    [
      'PUT directory/principals/:id/password',
      async (w, _self, revoke) =>
        w.api(await w.rootToken(), 'PUT', `directory/principals/${w.alice}/password`, {
          password: 'new-pencil-1',
          revokeAppPasswords: revoke,
        }),
    ],
  ]
  for (const [site, change] of rows) {
    test(`${site} also revokes every app password and ends what they opened`, async () => {
      const w = await world()
      const s = await before(w)
      const res = await change(w, s.self, true)
      assert.ok(res.status < 300, `${site}: ${res.status}`)
      assert.equal(await w.alive(s.fromApp), false, 'a token made from an app password')
      assert.equal(await w.holds(s.imapApp), false, 'an IMAP login with an app password')
      assert.equal(await w.basic('alice', w.app.secret), false, 'the app password')
      assert.deepEqual(
        (await w.f.dir.credentials(w.alice)).filter((c) => c.kind === 'app-password'),
        [],
      )
      assert.equal(await w.alive(s.self), site.startsWith('POST /auth'), 'the session that made the change')
      assert.equal(await w.basic('alice', 'new-pencil-1'), true, 'the new password')
      assert.ok(
        w.records.some((r) => /change=password app-passwords=revoked/.test(r.msg)),
        'the audit line records the choice',
      )
      await w.f.close()
    })

    test(`${site} keeps app passwords by default and says so`, async () => {
      const w = await world()
      const s = await before(w)
      assert.ok((await change(w, s.self)).status < 300)
      assert.equal(await w.basic('alice', w.app.secret), true)
      assert.equal(await w.holds(s.imapApp), true)
      assert.ok(w.records.some((r) => /change=password app-passwords=kept/.test(r.msg)))
      await w.f.close()
    })

    test(`${site} refuses a revokeAppPasswords that is not a boolean`, async () => {
      const w = await world()
      const s = await before(w)
      const res = await change(w, s.self, 'yes')
      assert.equal(res.status, 400)
      assert.equal(await w.basic('alice', 'pencil'), true, 'the password is unchanged')
      assert.equal(await w.basic('alice', w.app.secret), true)
      await w.f.close()
    })
  }
})

describe('revoking one app password', () => {
  for (const [site, path] of [
    ['DELETE /api/v1/me/credentials/<app password>', 'me/credentials'],
    ['DELETE directory/principals/:id/credentials/<app password>', 'directory/principals/:id/credentials'],
  ] as const) {
    test(`${site} ends what it opened, nothing else`, async () => {
      const w = await world()
      const s = await before(w)
      assert.equal(await w.basic('alice', w.app.secret), true)
      const token = path === 'me/credentials' ? s.self : await w.rootToken()
      const res = await w.api(token, 'DELETE', `${path.replace(':id', w.alice)}/${w.app.credential.id}`)
      assert.equal(res.status, 204)
      assert.equal(await w.alive(s.fromApp), false, 'a token made from it')
      assert.equal(await w.holds(s.imapApp), false, 'an IMAP login with it')
      assert.equal(await w.basic('alice', w.app.secret), false, 'its cached Basic login')
      assert.equal(await w.alive(s.self), true)
      assert.equal(await w.alive(s.other), true)
      assert.equal(await w.holds(s.imapPassword), true)
      await w.f.close()
    })
  }
  test('an unknown credential id is 404', async () => {
    const w = await world()
    const root = await w.rootToken()
    assert.equal((await w.api(root, 'DELETE', `directory/principals/${w.alice}/credentials/nope`)).status, 404)
    await w.f.close()
  })
})

describe('sign out everywhere', () => {
  for (const site of ['POST /auth/sign-out-everywhere', 'POST directory/principals/:id/sign-out-everywhere']) {
    test(`${site} ends every session, grant and app password`, async () => {
      const w = await world()
      const s = await before(w)
      const res = site.startsWith('POST /auth')
        ? await w.auth(s.self, 'POST', '/sign-out-everywhere')
        : await w.api(await w.rootToken(), 'POST', `directory/principals/${w.alice}/sign-out-everywhere`)
      assert.equal(res.status, 204)
      for (const token of [s.self, s.other, s.fromApp]) assert.equal(await w.alive(token), false)
      assert.equal(await w.holds(s.imapPassword), false)
      assert.equal(await w.holds(s.imapApp), false)
      assert.equal(await w.basic('alice', w.app.secret), false, 'the app password is revoked')
      assert.deepEqual(
        (await w.f.dir.credentials(w.alice)).filter((c) => c.kind === 'app-password'),
        [],
      )
      assert.equal(await w.basic('alice', 'pencil'), true, 'the password itself stays')
      await w.f.close()
    })
  }

  test('a cookie session is told to drop its cookie; an app password cannot do it', async () => {
    const w = await world()
    const login = await w.web.handle(
      new Request(`${ORIGIN}/auth/login`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'pencil' }),
      }),
      undefined,
      PEER,
    )
    const cookie = (login.headers.get('set-cookie') as string).split(';')[0] as string
    const { csrfToken } = (await login.json()) as { csrfToken: string }
    const res = await w.web.handle(
      new Request(`${ORIGIN}/auth/sign-out-everywhere`, {
        method: 'POST',
        headers: { origin: ORIGIN, cookie, 'x-csrf-token': csrfToken },
      }),
      undefined,
      PEER,
    )
    assert.equal(res.status, 204)
    assert.match(res.headers.get('set-cookie') ?? '', /Max-Age=0/)
    const app = await w.f.dir.admin.createAppPassword(w.alice, 'laptop', [])
    const fromApp = await w.login('alice', app.secret)
    assert.equal((await w.auth(fromApp, 'POST', '/sign-out-everywhere')).status, 403)
    await w.f.close()
  })
})

describe('Authenticator.current', () => {
  test('a login without a generation source lasts while the account is enabled', async () => {
    const f = await fixture()
    const { auth } = authenticator(f.dir)
    const r = await auth.password(ctx(), 'PLAIN', 'alice', 'pencil', null)
    assert.ok(r.ok)
    assert.equal((await auth.current(r.identity))?.id, f.alice.id)
    const foreign = { ...r.identity }
    assert.equal((await auth.current(foreign))?.id, f.alice.id, 'an identity it did not make: the account only')
    await f.dir.admin.upsertPrincipal({ ...f.alice, disabled: true })
    assert.equal(await auth.current(r.identity), null)
    await f.close()
  })

  test('a failed generation read counts as a change', async () => {
    const f = await fixture()
    let fail = true
    const { auth } = authenticator(f.dir, {
      generation: async () => {
        if (fail) throw new Error('kv down')
        return 0
      },
    })
    const r = await auth.password(ctx(), 'PLAIN', 'alice', 'pencil', null)
    assert.ok(r.ok)
    fail = false
    assert.equal(await auth.current(r.identity), null)
    await f.close()
  })
})

test('a password notice that cannot be sent is logged; the change stands', async () => {
  const f = await fixture()
  const { log, records } = testLog()
  const sessions = new SessionStore({ kv: new SqlKeyValueStore(f.db), idleMs: 60_000, absoluteMs: 60_000 })
  const credentials = new Credentials({
    sessions,
    directory: f.dir,
    log,
    notifyPassword: async () => {
      throw new Error('the queue is not running')
    },
  })
  await credentials.changed(f.alice.id, 'password')
  assert.equal(await sessions.generation(f.alice.id), 1)
  assert.ok(
    records.some((r) => r.level === 'warn' && /password notice .* not sent: the queue is not running/.test(r.msg)),
  )
  await f.close()
})
