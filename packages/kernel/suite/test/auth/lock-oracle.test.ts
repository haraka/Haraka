import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createBanService, createMemoryKv, type BanService, type MemoryKv } from 'haraka/ban'
import {
  Authenticator,
  createSaslService,
  loginMechanism,
  plainMechanism,
  type SaslService,
  saslServiceRef,
  scramMechanism,
} from 'haraka/sasl'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { Client as SmtpClient, type Started, start } from '../../../haraka/test/support.ts'
import { SessionStore, WebAuth } from '#auth'
import { AdminSession } from '../../src/admin-ui/session.ts'
import { loginPage } from '../../src/auth/oauth/page.ts'
import { SIGN_IN_HINT } from '../../src/auth/web/sign-in-hint.ts'
import { AuthClient } from '../../src/webmail/auth.ts'
import { startImap } from '../imap/support/fixtures.ts'
import { Client as SieveClient, startServer as startSieve } from '../managesieve/support.ts'
import { Pop3Client, startServer as startPop3 } from '../pop3/support/server.ts'
import { ctx, drive, type Fixture, fixture, scramClient, testLog, text } from './support.ts'

// A lock must not tell a real account from a made-up name. A locked attempt answers exactly as a wrong password
// does, on every protocol, even with the right password; a name without an account is never locked.
const b64 = (s: string) => Buffer.from(s).toString('base64')
const CREDENTIALS = [
  ['alice', 'pencil'],
  ['alice', 'wrong'],
  ['ghost', 'pencil'],
  ['ghost', 'wrong'],
] as const

let f: Fixture
let kv: MemoryKv
let ban: BanService
let auth: Authenticator
let sasl: SaslService
let now = 1_800_000_000_000
const clock = { now: () => now, monotonic: () => now }

before(async () => {
  f = await fixture({ now: () => now })
  kv = createMemoryKv(clock)
  const { log } = testLog()
  ban = createBanService({
    kv,
    log,
    clock,
    accountExists: async (name) => (await f.dir.lookup(name))?.kind === 'individual',
  })
  auth = new Authenticator({
    directory: f.dir,
    log,
    throttle: ban,
    now: clock.now,
    policy: { plaintextWithoutTls: true },
  })
  sasl = createSaslService({
    authenticator: auth,
    mechanisms: [
      plainMechanism(auth),
      loginMechanism(auth),
      scramMechanism(auth, { serverSecret: Buffer.alloc(32, 1), iterations: 4096 }),
    ],
  })
  // alice and ghost are refused 30 times from loopback, where every client below connects from: alice is locked
  // there, ghost has no account to lock; then a flood of failed logins with made-up names from elsewhere
  const loopback = { protocol: 'imap', remoteIp: '127.0.0.1', tls: null, service: 'imap', host: '' } as const
  for (const name of ['alice', 'ghost'])
    for (let i = 0; i < 30; i++) await auth.password(loopback, 'PLAIN', name, 'bad', null)
  for (let i = 0; i < 50_000; i++) {
    const net = Math.floor(i / 9)
    const remoteIp = `2001:db8:${(net >> 16) & 0xffff}:${net & 0xffff}::1`
    await auth.password({ ...loopback, remoteIp }, 'PLAIN', `u${i}`, 'bad', null)
  }
  now += 60_000
})
after(async () => {
  kv?.close()
  await f?.close()
})

/** One fresh connection per attempt; every transcript must equal the first (a wrong password for alice). */
async function sameAnswers(attempt: (user: string, password: string) => Promise<unknown>) {
  const answers = []
  for (const [user, password] of CREDENTIALS) answers.push(await attempt(user, password))
  for (const [i, answer] of answers.entries()) assert.deepEqual(answer, answers[1], `${CREDENTIALS[i]?.join('/')}`)
  return answers[1]
}

describe('a locked account answers as a wrong password, as a made-up name does', () => {
  test('the ban service: alice is locked from loopback, ghost is not; their delays are the same', async () => {
    assert.equal((await ban.check('127.0.0.1', 'alice')).locked, true)
    assert.equal((await ban.check('127.0.0.1', 'ghost')).locked, undefined)
    // past account_delay_threshold (100) both wait the same; the flood evicted the counters of the first 30
    const at = (i: number) =>
      ({ protocol: 'imap', remoteIp: `2001:db8:ffff:${i}::1`, tls: null, service: 'imap', host: '' }) as const
    for (const name of ['alice', 'ghost'])
      for (let i = 0; i < 101; i++) await auth.password(at(i), 'PLAIN', name, 'bad', null)
    const delays = await Promise.all(['alice', 'ghost'].map(async (n) => (await ban.check('203.0.113.1', n)).delayMs))
    assert.deepEqual(delays, [100, 100])
    // the protocols below start from no delay; the lock stays
    for (const username of ['alice', 'ghost'])
      await ban.success({ ip: '2001:db8:ffff::1', username, protocol: 'imap', at: now })
    assert.equal((await ban.check('127.0.0.1', 'alice')).locked, true)
  })

  test('SMTP AUTH PLAIN and LOGIN', async (t) => {
    const s: Started = await start({}, { services: [{ ref: saslServiceRef, impl: sasl }] })
    t.after(() => s.stop())
    const smtp = async (user: string, password: string) => {
      const c = await SmtpClient.connect(s.port)
      try {
        await c.read()
        await c.send('EHLO client.test')
        const plain = await c.send(`AUTH PLAIN ${b64(`\0${user}\0${password}`)}`)
        const login = [await c.send('AUTH LOGIN'), await c.send(b64(user)), await c.send(b64(password))]
        return [plain, ...login]
      } finally {
        c.close()
      }
    }
    assert.deepEqual(await sameAnswers(smtp), [
      '535 5.7.8 Authentication failed',
      '334 VXNlcm5hbWU6',
      '334 UGFzc3dvcmQ6',
      '535 5.7.8 Authentication failed',
    ])
  })

  test('IMAP LOGIN and AUTHENTICATE PLAIN', async (t) => {
    const server = await startImap({ sasl })
    t.after(() => server.close())
    const imap = async (user: string, password: string) => {
      const c = new RawImap(server.port)
      try {
        await c.greeting
        return [
          await c.run(`LOGIN ${user} ${password}`),
          await c.run(`AUTHENTICATE PLAIN ${b64(`\0${user}\0${password}`)}`),
        ]
      } finally {
        c.close()
      }
    }
    assert.deepEqual(await sameAnswers(imap), [
      ['T1 NO [AUTHENTICATIONFAILED] Authentication failed'],
      ['T2 NO [AUTHENTICATIONFAILED] Authentication failed'],
    ])
  })

  test('POP3 USER/PASS and AUTH PLAIN', async (t) => {
    const server = await startPop3({ service: sasl, config: { main: { login_requires_tls: false } } })
    t.after(() => server.close())
    const pop3 = async (user: string, password: string) => {
      const c = await Pop3Client.connect(server.port)
      try {
        return [
          await c.command(`USER ${user}`),
          await c.command(`PASS ${password}`),
          await c.command(`AUTH PLAIN ${b64(`\0${user}\0${password}`)}`),
        ]
      } finally {
        c.close()
      }
    }
    assert.deepEqual(await sameAnswers(pop3), [
      '+OK Send PASS\r\n',
      '-ERR [AUTH] Authentication failed\r\n',
      '-ERR [AUTH] Authentication failed\r\n',
    ])
  })

  test('ManageSieve AUTHENTICATE PLAIN', async (t) => {
    const server = await startSieve({ sasl }, { mode: 'none' })
    t.after(() => server.close())
    const sieve = async (user: string, password: string) => {
      const c = await SieveClient.connect(server.port)
      try {
        return await c.command(`AUTHENTICATE "PLAIN" "${b64(`\0${user}\0${password}`)}"`)
      } finally {
        c.end()
      }
    }
    assert.equal(await sameAnswers(sieve), 'NO "Authentication failed"\r\n')
  })

  test('HTTP: the web sign-in and Basic (JMAP, DAV) give the same status and body', async () => {
    const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000, now: clock.now })
    const web = new WebAuth({
      authenticator: auth,
      sessions,
      kv,
      cookieMaxAgeSeconds: 86_400,
      allowBasic: true,
      now: clock.now,
    })
    const info = { ip: '127.0.0.1', secure: true }
    const http = async (user: string, password: string) => {
      const login = await web.handle(
        new Request('https://mail.example.com/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://mail.example.com' },
          body: JSON.stringify({ username: user, password }),
        }),
        undefined,
        info,
      )
      const basic = await web.verifyRequest(
        new Request('https://mail.example.com/jmap/session', {
          headers: { authorization: `Basic ${b64(`${user}:${password}`)}` },
        }),
        info,
      )
      const refused = basic.ok ? null : basic.response
      return [login.status, await login.text(), refused?.status, await refused?.text()]
    }
    const answer = (await sameAnswers(http)) as unknown[]
    assert.deepEqual([answer[0], answer[2]], [401, 401])
  })

  test('SCRAM-SHA-256: the final answer is the same invalid-proof', async () => {
    const scram = scramMechanism(auth, { serverSecret: Buffer.alloc(32, 1), iterations: 4096 })
    const run = async (user: string, password: string) => {
      const client = scramClient(user, password)
      const ex = scram.start(ctx({ remoteIp: '127.0.0.1' }))
      const [first] = await drive(ex, client.first)
      const final = client.final(text(first?.type === 'challenge' ? first.data : undefined))
      const last = await ex.step(new TextEncoder().encode(final.message))
      return [last.type, last.type === 'failure' && text(last.data)]
    }
    assert.deepEqual(await sameAnswers(run), ['failure', 'e=invalid-proof'])
  })

  test('web sign-in pages: one hint under every failure; locked and wrong get the same bytes and the same words', async () => {
    const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000, now: clock.now })
    const web = new WebAuth({ authenticator: auth, sessions, kv, cookieMaxAgeSeconds: 86_400, now: clock.now })
    const origin = 'https://mail.example.com'
    const bodies: string[] = []
    const fetchLike = async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      headers.set('origin', origin)
      const res = await web.handle(new Request(new URL(String(url), origin), { ...init, headers }), undefined, {
        ip: '127.0.0.1',
        secure: true,
      })
      bodies.push(await res.clone().text())
      return res
    }
    const webmail = async (user: string, password: string) => {
      bodies.length = 0
      const message = await new AuthClient('/auth', { fetch: fetchLike }).login(user, password).then(
        () => 'signed in',
        (err: Error) => err.message,
      )
      return [message, ...bodies]
    }
    const [message] = (await sameAnswers(webmail)) as string[]
    assert.equal(message, `Wrong username or password. ${SIGN_IN_HINT}`)
    const admin = async (user: string, password: string) => {
      bodies.length = 0
      const session = new AdminSession({ authUrl: '/auth', apiUrl: '/api/v1' }, fetchLike)
      await session.signIn(user, password)
      return [session.store.get().error, ...bodies]
    }
    const [error] = (await sameAnswers(admin)) as string[]
    assert.equal(error, `Wrong username, password or code. ${SIGN_IN_HINT}`)
    assert.ok(loginPage('n', 'client', 'site').includes(JSON.stringify(SIGN_IN_HINT)))
    // a failure after the sign-in itself went through is no failed sign-in: no hint
    const loadFails = new AdminSession({ authUrl: '/auth', apiUrl: '/api/v1' }, async (url) =>
      String(url).endsWith('/login')
        ? Response.json({ principal: 'p', username: 'alice', csrfToken: 'c' })
        : new Response(null, { status: 500 }),
    )
    await loadFails.signIn('alice', 'pencil')
    assert.equal(loadFails.store.get().error?.includes(SIGN_IN_HINT), false)
  })
})
