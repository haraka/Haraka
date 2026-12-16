import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { base32Decode, hotp, SessionStore, SqlKeyValueStore, type TokenVerifier, totpStep, WebAuth } from '#auth'
import { authenticator, type Fixture, fixture, view } from './support.ts'

let f: Fixture
let now = 1_800_000_000_000
before(async () => {
  f = await fixture({ now: () => now })
})
after(() => f.close())

const ORIGIN = 'https://mail.example.com'
const jwt: TokenVerifier = { name: 'jwt', verify: async (t) => (t === 'jwt-alice' ? { login: 'alice' } : null) }

function setup(options: Partial<ConstructorParameters<typeof WebAuth>[0]> = {}) {
  const kv = new SqlKeyValueStore(f.db, () => now)
  const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000, now: () => now })
  const a = authenticator(f.dir, { tokens: [sessions.verifier(), jwt] })
  const web = new WebAuth({
    authenticator: a.auth,
    sessions,
    kv,
    cookieMaxAgeSeconds: 86_400,
    now: () => now,
    ...options,
  })
  return { web, sessions, kv, ...a }
}

const req = (
  method: string,
  path: string,
  init: { body?: unknown; headers?: Record<string, string>; form?: boolean } = {},
) =>
  new Request(`${ORIGIN}${path}`, {
    method,
    headers: {
      ...(init.body === undefined
        ? {}
        : { 'content-type': init.form ? 'application/x-www-form-urlencoded' : 'application/json' }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: init.form ? String(init.body) : JSON.stringify(init.body) }),
  })

const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] as string
const body = async (res: Response) => (await res.json()) as Record<string, unknown>
const info = { ip: '198.51.100.7', secure: true }

async function login(web: WebAuth, username = 'alice', password = 'pencil', extra: Record<string, string> = {}) {
  const res = await web.handle(
    req('POST', '/auth/login', { body: { username, password, ...extra }, headers: { origin: ORIGIN } }),
    undefined,
    info,
  )
  return { res, cookie: cookieOf(res), json: res.status === 200 ? await body(res) : await body(res) }
}

describe('cookie sessions', () => {
  test('login sets an HttpOnly Secure SameSite=Strict __Host- cookie and returns the CSRF token', async () => {
    const { web, successes } = setup()
    const { res, cookie, json } = await login(web)
    assert.equal(res.status, 200)
    const header = res.headers.get('set-cookie') as string
    assert.match(
      header,
      /^__Host-haraka_session=hks_[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=86400$/,
    )
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(json.principal, f.alice.id)
    assert.equal(typeof json.csrfToken, 'string')
    assert.equal(successes[0]?.ip, '198.51.100.7')
    const v = await web.verifyRequest(req('GET', '/jmap/session', { headers: { cookie } }))
    assert.equal(v.ok && v.via, 'cookie')
    assert.equal(v.ok && v.identity.account, f.alice.account)
    const s = await web.handle(req('GET', '/auth/session', { headers: { cookie } }))
    assert.equal((await body(s)).csrfToken, json.csrfToken)
  })

  test('unsafe cookie requests need X-CSRF-Token and a same-origin Origin', async () => {
    const { web } = setup({ origins: ['https://webmail.example.com'] })
    const { cookie, json } = await login(web)
    const csrf = json.csrfToken as string
    const post = (headers: Record<string, string>) =>
      web.verifyRequest(req('POST', '/jmap/api', { headers: { cookie, ...headers } }))
    const noToken = await post({ origin: ORIGIN })
    assert.equal(!noToken.ok && noToken.response.status, 403)
    const upgradeBypass = await post({ origin: ORIGIN, upgrade: 'websocket' })
    assert.equal(!upgradeBypass.ok && upgradeBypass.response.status, 403)
    assert.equal((await post({ origin: ORIGIN, 'x-csrf-token': 'wrong' })).ok, false)
    assert.equal((await post({ origin: 'https://evil.example', 'x-csrf-token': csrf })).ok, false)
    assert.equal((await post({ 'sec-fetch-site': 'cross-site', 'x-csrf-token': csrf })).ok, false)
    assert.equal((await post({ origin: ORIGIN, 'x-csrf-token': csrf })).ok, true)
    assert.equal((await post({ origin: 'https://webmail.example.com', 'x-csrf-token': csrf })).ok, true)
    assert.equal((await post({ 'sec-fetch-site': 'same-origin', 'x-csrf-token': csrf })).ok, true)
    assert.equal((await post({ 'x-csrf-token': csrf })).ok, true)
  })

  test('a WebSocket handshake with the cookie must come from the same origin (RFC 6455 §10.2)', async () => {
    const { web } = setup({ origins: ['https://webmail.example.com'] })
    const { cookie } = await login(web)
    // a handshake is a GET that cannot carry X-CSRF-Token; browsers always send Origin and no CORS applies
    const ws = (headers: Record<string, string>) =>
      web.verifyRequest(
        req('GET', '/jmap/ws', { headers: { cookie, upgrade: 'websocket', connection: 'Upgrade', ...headers } }),
      )
    const evil = await ws({ origin: 'https://evil.example' })
    assert.equal(!evil.ok && evil.response.status, 403)
    assert.equal((await ws({ origin: 'https://sibling.example.com' })).ok, false)
    assert.equal((await ws({ origin: ORIGIN })).ok, true)
    assert.equal((await ws({ origin: 'https://webmail.example.com' })).ok, true)
  })

  test('cross-origin login is refused; form bodies work', async () => {
    const { web } = setup()
    const evil = await web.handle(
      req('POST', '/auth/login', {
        body: { username: 'alice', password: 'pencil' },
        headers: { origin: 'https://evil.example' },
      }),
    )
    assert.equal(evil.status, 403)
    const form = await web.handle(req('POST', '/auth/login', { body: 'username=alice&password=pencil', form: true }))
    assert.equal(form.status, 200)
  })

  test('logout revokes the session and clears the cookie', async () => {
    const { web } = setup()
    const { cookie, json } = await login(web)
    const out = await web.handle(
      req('POST', '/auth/logout', { headers: { cookie, origin: ORIGIN, 'x-csrf-token': json.csrfToken as string } }),
    )
    assert.equal(out.status, 204)
    assert.match(out.headers.get('set-cookie') as string, /Max-Age=0/)
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: { cookie } }))).ok, false)
    assert.equal((await web.handle(req('POST', '/auth/logout'))).status, 401)
  })

  test('idle and absolute expiry; a disabled principal is logged out at once', async () => {
    const { web } = setup()
    const { cookie } = await login(web)
    now += 3_500_000
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: { cookie } }))).ok, true)
    now += 3_500_000
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: { cookie } }))).ok, true)
    now += 3_700_000
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: { cookie } }))).ok, false)
    const second = await login(web)
    for (let i = 0; i < 30; i++) {
      now += 3_000_000
      await web.verifyRequest(req('GET', '/', { headers: { cookie: second.cookie } }))
    }
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: { cookie: second.cookie } }))).ok, false)
    const third = await login(web)
    await f.dir.admin.upsertPrincipal({ ...f.alice, disabled: true })
    try {
      const v = await web.verifyRequest(req('GET', '/', { headers: { cookie: third.cookie } }))
      assert.equal(!v.ok && v.response.status, 401)
    } finally {
      await f.dir.admin.upsertPrincipal({ ...f.alice, disabled: false })
    }
  })

  test('login failures: 401, 429 when throttled, 400/415 on bad bodies', async () => {
    const { web, blocked, failures } = setup()
    assert.equal((await login(web, 'alice', 'nope')).res.status, 401)
    assert.equal(failures.at(-1)?.ip, '198.51.100.7')
    blocked.add('alice')
    const throttled = await login(web)
    assert.equal(throttled.res.status, 429)
    assert.equal(throttled.res.headers.get('retry-after'), '900')
    const bad = await web.handle(req('POST', '/auth/login', { body: { username: 'alice' } }))
    assert.equal(bad.status, 400)
    const notString = await web.handle(req('POST', '/auth/login', { body: { username: 1, password: 'x' } }))
    assert.equal(notString.status, 400)
    const text = await web.handle(
      new Request(`${ORIGIN}/auth/login`, { method: 'POST', body: 'x', headers: { 'content-type': 'text/plain' } }),
    )
    assert.equal(text.status, 415)
    const broken = await web.handle(
      new Request(`${ORIGIN}/auth/login`, {
        method: 'POST',
        body: '{',
        headers: { 'content-type': 'application/json' },
      }),
    )
    assert.equal(broken.status, 400)
    const array = await web.handle(
      new Request(`${ORIGIN}/auth/login`, {
        method: 'POST',
        body: '[]',
        headers: { 'content-type': 'application/json' },
      }),
    )
    assert.equal(array.status, 400)
    const big = await web.handle(
      new Request(`${ORIGIN}/auth/login`, {
        method: 'POST',
        body: 'x'.repeat(70_000),
        headers: { 'content-type': 'application/json' },
      }),
    )
    assert.equal(big.status, 413)
    const declared = await web.handle(
      new Request(`${ORIGIN}/auth/login`, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json', 'content-length': '999999' },
      }),
    )
    assert.equal(declared.status, 413)
    assert.equal((await web.handle(req('GET', '/auth/nothing'))).status, 404)
  })

  test('an app password cannot log in to the web UI', async () => {
    const { web } = setup()
    const { secret } = await f.dir.admin.createAppPassword(f.alice.id, 'web?', [])
    assert.equal((await login(web, 'alice', secret)).res.status, 401)
  })
})

describe('bearer tokens and Basic', () => {
  test('/auth/token issues a Bearer session token; app passwords allowed there', async () => {
    const { web } = setup()
    const res = await web.handle(
      req('POST', '/auth/token', { body: { username: 'alice', password: 'pencil' } }),
      undefined,
      info,
    )
    const json = await body(res)
    assert.equal(json.token_type, 'Bearer')
    assert.equal(res.headers.get('set-cookie'), null)
    assert.equal(json.csrfToken, undefined)
    const bearer = { authorization: `Bearer ${json.access_token}` }
    const v = await web.verifyRequest(req('POST', '/jmap/api', { headers: bearer }))
    assert.equal(v.ok && v.via, 'bearer')
    const s = await body(await web.handle(req('GET', '/auth/session', { headers: bearer })))
    assert.equal(s.principal, f.alice.id)
    assert.equal((await web.handle(req('POST', '/auth/logout', { headers: bearer }))).status, 204)
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: bearer }))).ok, false)
    const { secret } = await f.dir.admin.createAppPassword(f.alice.id, 'cli', ['http'])
    const viaApp = await web.handle(req('POST', '/auth/token', { body: { username: 'alice', password: secret } }))
    assert.equal(viaApp.status, 200)
  })

  test('a session cookie token is not accepted as a cookie when issued as bearer, and vice versa works', async () => {
    const { web } = setup()
    const tokenRes = await body(
      await web.handle(req('POST', '/auth/token', { body: { username: 'alice', password: 'pencil' } })),
    )
    const asCookie = await web.verifyRequest(
      req('GET', '/', { headers: { cookie: `__Host-haraka_session=${tokenRes.access_token}` } }),
    )
    assert.equal(asCookie.ok, false)
    const { cookie } = await login(web)
    const asBearer = await web.verifyRequest(
      req('POST', '/', { headers: { authorization: `Bearer ${cookie.split('=')[1]}` } }),
    )
    assert.equal(asBearer.ok, true)
  })

  test('other bearer verifiers (OIDC) are tried after sessions', async () => {
    const { web } = setup()
    const v = await web.verifyRequest(req('GET', '/', { headers: { authorization: 'Bearer jwt-alice' } }))
    assert.equal(v.ok && v.identity.credential, 'token')
    assert.equal(v.ok && v.session, null)
    const no = await web.verifyRequest(req('GET', '/', { headers: { authorization: 'Bearer nope' } }))
    assert.equal(!no.ok && no.response.status, 401)
    assert.match((!no.ok && no.response.headers.get('www-authenticate')) as string, /Bearer realm="haraka", Basic/)
    const odd = await web.verifyRequest(req('GET', '/', { headers: { authorization: 'Negotiate abc' } }))
    assert.equal(odd.ok, false)
    const none = await web.verifyRequest(req('GET', '/'))
    assert.equal(none.ok, false)
    for (const h of [{ 'sec-fetch-mode': 'cors' }, { cookie: 'other=1' }, { 'x-csrf-token': 'x' }] as Record<
      string,
      string
    >[]) {
      const page = await web.verifyRequest(req('POST', '/jmap/api', { headers: h }))
      assert.equal(!page.ok && page.response.headers.get('www-authenticate'), 'Bearer realm="haraka"')
    }
  })

  test('Basic: password or app password, cached for a minute, refused over plain HTTP and when disabled', async () => {
    const { web } = setup()
    const basic = (u: string, p: string) => ({ authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` })
    const v = await web.verifyRequest(req('GET', '/', { headers: basic('alice', 'pencil') }), info)
    assert.equal(v.ok && v.via, 'basic')
    const again = await web.verifyRequest(req('GET', '/', { headers: basic('alice', 'pencil') }), info)
    assert.equal(again.ok, true)
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: basic('alice', 'nope') }), info)).ok, false)
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: basic('', 'x') }), info)).ok, false)
    // A password needs TLS and a known peer (auto-ban counts by IP), so an unknown peer is refused too
    for (const peer of [
      { ip: info.ip, secure: false },
      { ip: info.ip },
      { secure: true },
      { ip: '', secure: true },
      undefined,
    ]) {
      const fresh = setup()
      const refused = await fresh.web.verifyRequest(req('GET', '/', { headers: basic('alice', 'pencil') }), peer)
      assert.equal(refused.ok, false, JSON.stringify(peer))
    }
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.2', '::ffff:7f00:2', '127.1.2.3']) {
      const local = await setup().web.verifyRequest(req('GET', '/', { headers: basic('alice', 'pencil') }), {
        ip,
        secure: false,
      })
      assert.equal(local.ok, true, `plain HTTP from loopback ${ip}`)
    }
    const off = setup({ allowBasic: false })
    assert.equal((await off.web.verifyRequest(req('GET', '/', { headers: basic('alice', 'pencil') }), info)).ok, false)
    const none = await off.web.verifyRequest(req('GET', '/'))
    assert.equal(!none.ok && none.response.headers.get('www-authenticate'), 'Bearer realm="haraka"')
    const { blocked } = setup()
    const t = setup()
    t.blocked.add('bob')
    const throttled = await t.web.verifyRequest(req('GET', '/', { headers: basic('bob', 'x') }), info)
    assert.equal(!throttled.ok && throttled.response.status, 429)
    assert.equal(blocked.size, 0)
  })

  test('a failing KV answers 503', async () => {
    const broken = {
      get: async () => Promise.reject(new Error('kv down')),
      set: async () => {},
      incr: async () => 1,
      delete: async () => false,
    }
    const sessions = new SessionStore({ kv: broken, idleMs: 1000, absoluteMs: 10_000 })
    const a = authenticator(f.dir)
    const web = new WebAuth({ authenticator: a.auth, sessions, kv: broken, cookieMaxAgeSeconds: 10 })
    const v = await web.verifyRequest(
      req('GET', '/', { headers: { cookie: `__Host-haraka_session=hks_${'a'.repeat(43)}` } }),
    )
    assert.equal(!v.ok && v.response.status, 503)
    const res = await web.handle(req('POST', '/auth/login', { body: { username: 'alice', password: 'pencil' } }))
    assert.equal(res.status, 503)
    const ac = new AbortController()
    ac.abort(new Error('gone'))
    await assert.rejects(
      web.verifyRequest(
        req('GET', '/', { headers: { cookie: `__Host-haraka_session=hks_${'a'.repeat(43)}` } }),
        undefined,
        ac.signal,
      ),
      /kv down/,
    )
    const res2 = await web.handle(
      req('POST', '/auth/login', { body: { username: 'alice', password: 'pencil' } }),
      ac.signal,
    )
    assert.equal(res2.status, 503)
  })
})

describe('TOTP and password change', () => {
  const codeFor = (secret: string, step = totpStep(now)) => hotp(base32Decode(secret) as Buffer, step)

  test('enrol, confirm, log in with the code, replay refused, disable', async () => {
    const { web } = setup({ issuer: 'Example' })
    const { cookie, json } = await login(web)
    const h = { cookie, origin: ORIGIN, 'x-csrf-token': json.csrfToken as string }
    const setupRes = await body(await web.handle(req('POST', '/auth/totp/setup', { headers: h })))
    const secret = setupRes.secret as string
    assert.match(setupRes.uri as string, /^otpauth:\/\/totp\/Example:alice%40example\.com\?secret=/)
    const wrong = await web.handle(req('POST', '/auth/totp/confirm', { headers: h, body: { code: '000000' } }))
    assert.equal(wrong.status, 401)
    assert.equal(
      (await web.handle(req('POST', '/auth/totp/confirm', { headers: h, body: { code: codeFor(secret) } }))).status,
      204,
    )
    assert.equal((await web.handle(req('POST', '/auth/totp/setup', { headers: h }))).status, 409)
    assert.equal(
      (await web.handle(req('POST', '/auth/totp/confirm', { headers: h, body: { code: codeFor(secret) } }))).status,
      409,
    )

    const needs = await login(web)
    assert.equal(needs.res.status, 401)
    assert.equal(needs.json.type, 'totp-required')
    assert.equal((await login(web, 'alice', 'pencil', { totp: codeFor(secret) })).res.status, 401)
    now += 30_000
    const ok = await login(web, 'alice', 'pencil', { totp: codeFor(secret) })
    assert.equal(ok.res.status, 200)
    assert.equal((await login(web, 'alice', 'pencil', { totp: codeFor(secret) })).res.status, 401)
    const token = await web.handle(req('POST', '/auth/token', { body: { username: 'alice', password: 'pencil' } }))
    assert.equal(token.status, 401)

    const h2 = { cookie: ok.cookie, origin: ORIGIN, 'x-csrf-token': ok.json.csrfToken as string }
    assert.equal(
      (await web.handle(req('POST', '/auth/totp/disable', { headers: h2, body: { code: codeFor(secret) } }))).status,
      401,
    )
    now += 30_000
    assert.equal(
      (await web.handle(req('POST', '/auth/totp/disable', { headers: h2, body: { code: codeFor(secret) } }))).status,
      204,
    )
    assert.equal(
      (await web.handle(req('POST', '/auth/totp/disable', { headers: h2, body: { code: '123456' } }))).status,
      409,
    )
    assert.equal((await login(web)).res.status, 200)
    assert.equal((await web.handle(req('POST', '/auth/totp/setup'))).status, 401)
  })

  test('TOTP codes are not checked while the account is throttled', async () => {
    const { web, blocked, locked } = setup()
    const { cookie, json } = await login(web)
    const h = { cookie, origin: ORIGIN, 'x-csrf-token': json.csrfToken as string }
    const totp = (path: string, code: string) =>
      web.handle(req('POST', path, { headers: h, body: { code } }), undefined, info)
    const secret = (await body(await web.handle(req('POST', '/auth/totp/setup', { headers: h })))).secret as string
    blocked.add('alice')
    assert.equal((await totp('/auth/totp/confirm', codeFor(secret))).status, 429)
    blocked.delete('alice')
    // locked: the right code answers as a wrong one
    locked.add('alice')
    assert.equal((await totp('/auth/totp/confirm', codeFor(secret))).status, 401)
    locked.delete('alice')
    assert.equal((await totp('/auth/totp/confirm', codeFor(secret))).status, 204)
    now += 30_000
    blocked.add('alice')
    assert.equal((await totp('/auth/totp/disable', codeFor(secret))).status, 429)
    blocked.delete('alice')
    locked.add('alice')
    assert.equal((await totp('/auth/totp/disable', codeFor(secret))).status, 401)
    locked.delete('alice')
    now += 30_000
    assert.equal((await totp('/auth/totp/disable', codeFor(secret))).status, 204)
  })

  test('password change: checks the current one, enforces length, logs out other sessions', async () => {
    const { web } = setup({ minPasswordLength: 10 })
    const other = await login(web)
    const { cookie, json } = await login(web)
    const h = { cookie, origin: ORIGIN, 'x-csrf-token': json.csrfToken as string }
    const change = (b: object, headers = h) => web.handle(req('POST', '/auth/password', { headers, body: b }))
    assert.equal((await change({ current: 'wrong', new: 'long enough pw' })).status, 401)
    assert.equal((await change({ current: 'pencil', new: 'short' })).status, 400)
    const res = await change({ current: 'pencil', new: 'a much better one' })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('set-cookie') as string, /^__Host-haraka_session=hks_/)
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: { cookie: other.cookie } }))).ok, false)
    assert.equal((await web.verifyRequest(req('GET', '/', { headers: { cookie: cookieOf(res) } }))).ok, true)
    const tokenRes = await body(
      await web.handle(req('POST', '/auth/token', { body: { username: 'alice', password: 'a much better one' } })),
    )
    const viaBearer = await change({ current: 'a much better one', new: 'pencil-pencil' }, {
      authorization: `Bearer ${tokenRes.access_token}`,
    } as never)
    assert.equal((await body(viaBearer)).token_type, 'Bearer')
    await f.dir.admin.setPassword(f.alice.id, 'pencil')
    assert.equal((await change({ current: 'x', new: 'y' }, {} as never)).status, 401)
  })

  test('a read-only directory has no password or TOTP endpoints', async () => {
    const ro = view(f.dir, { admin: undefined, totp: undefined })
    const kv = new SqlKeyValueStore(f.db, () => now)
    const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000, now: () => now })
    const web = new WebAuth({
      authenticator: authenticator(ro).auth,
      sessions,
      kv,
      cookieMaxAgeSeconds: 60,
      now: () => now,
    })
    const tok = await body(
      await web.handle(req('POST', '/auth/token', { body: { username: 'alice', password: 'pencil' } })),
    )
    const h = { authorization: `Bearer ${tok.access_token}` }
    assert.equal((await web.handle(req('POST', '/auth/password', { headers: h, body: {} }))).status, 405)
    assert.equal((await web.handle(req('POST', '/auth/totp/setup', { headers: h }))).status, 405)
    const noTotp = view(f.dir, { totp: undefined })
    const web2 = new WebAuth({
      authenticator: authenticator(noTotp).auth,
      sessions,
      kv,
      cookieMaxAgeSeconds: 60,
      now: () => now,
    })
    assert.equal((await web2.handle(req('POST', '/auth/totp/setup', { headers: h }))).status, 405)
    assert.equal(
      (await web2.handle(req('POST', '/auth/login', { body: { username: 'alice', password: 'pencil' } }))).status,
      200,
    )
  })
})

describe('SessionStore', () => {
  test('rejects malformed tokens without a KV read; revokeAll bumps the generation', async () => {
    const kv = new SqlKeyValueStore(f.db, () => now)
    const store = new SessionStore({ kv, idleMs: 1000, absoluteMs: 5000, now: () => now })
    assert.equal(await store.get('nope'), null)
    assert.equal(await store.revoke('nope'), false)
    const { token } = await store.create(
      { principal: f.alice.id, username: 'alice', credential: 'password', mechanism: 'PASSWORD' },
      'bearer',
    )
    assert.ok(await store.get(token))
    await store.revokeAll(f.alice.id)
    assert.equal(await store.get(token), null)
    const fresh = await store.create(
      { principal: f.alice.id, username: 'alice', credential: 'password', mechanism: 'PASSWORD' },
      'bearer',
    )
    assert.ok(await store.get(fresh.token))
    assert.equal(await store.verifier().verify('hks_x'), null)
    const hit = await store.verifier().verify(fresh.token)
    assert.equal(hit && 'principal' in hit && hit.principal, f.alice.id)
    assert.equal(await hit?.live?.(), true)
    await store.revokeAll(f.alice.id)
    assert.equal(await hit?.live?.(), false, 'a login made with the token ends with its session')
  })

  test('two credential changes at once each end the session the other kept', async () => {
    const kv = new SqlKeyValueStore(f.db, () => now)
    const store = new SessionStore({ kv, idleMs: 60_000, absoluteMs: 60_000, now: () => now })
    const open = () =>
      store.create({ principal: f.bob.id, username: 'bob', credential: 'password', mechanism: 'PASSWORD' }, 'bearer')
    const [a, b] = await Promise.all([open(), open()])
    await Promise.all([store.revokeAll(f.bob.id, a.token), store.revokeAll(f.bob.id, b.token)])
    const alive = [await store.get(a.token), await store.get(b.token)].filter(Boolean)
    assert.equal(alive.length, 1)
  })
})
