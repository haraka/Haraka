import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { Authenticator, type DirectoryBackend, OAuthServer, SessionStore, WebAuth } from '#auth'
import { createBanService, createMemoryKv, type MemoryKv } from 'haraka/ban'
import { authenticator, type Fixture, fixture, testLog } from './support.ts'

// The memory KV evicts its oldest plain keys past its cap. Whoever is signed in must not be signed out by that: a
// flood of failed logins (each writes counters) or of any other evictable keys.
const ORIGIN = 'https://mail.example.com'
const RESOURCE = `${ORIGIN}/mcp`
const REDIRECT = 'http://127.0.0.1:33418/callback'
const INFO = { ip: '192.0.2.1', secure: true }

let f: Fixture
let kv: MemoryKv
let now = 1_800_000_000_000
before(async () => {
  f = await fixture({ now: () => now })
})
after(async () => {
  kv?.close()
  await f.close()
})

function world() {
  kv = createMemoryKv({ now: () => now, monotonic: () => now })
  const { log } = testLog()
  const ban = createBanService({ kv, log, clock: { now: () => now, monotonic: () => now } })
  const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000, now: () => now })
  const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()], throttle: ban })
  const web = new WebAuth({ authenticator: auth, sessions, kv, cookieMaxAgeSeconds: 86_400, now: () => now })
  const oauth = new OAuthServer({
    kv,
    webAuth: web,
    directory: f.dir,
    log,
    accessTtlSeconds: 3600,
    refreshTtlSeconds: 30 * 86_400,
    dynamicRegistration: true,
    clientMetadataDocuments: false,
    now: () => now,
  })
  oauth.registerResource({ path: '/mcp', name: 'MCP', scopes: { read: 'Read' }, defaultScopes: ['read'] })
  // failed logins as an attacker makes them: unknown names, never banned (fewer than ip_threshold per /64)
  const nobody = { lookup: async () => null } as unknown as DirectoryBackend
  const flooder = new Authenticator({ directory: nobody, log, throttle: ban, now: () => now })
  const flood = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const net = Math.floor(i / 9)
      const ip = `2001:db8:${(net >> 16) & 0xffff}:${net & 0xffff}::1`
      const ctx = { protocol: 'imap', remoteIp: ip, tls: null, service: 'imap', host: '' } as const
      await flooder.password(ctx, 'PLAIN', `u${i}`, 'bad', null)
    }
  }
  return { sessions, web, oauth, flood }
}

async function signIn(web: WebAuth): Promise<string> {
  const res = await web.handle(
    new Request(`${ORIGIN}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ username: 'alice', password: 'pencil' }),
    }),
    undefined,
    INFO,
  )
  assert.equal(res.status, 200)
  return (res.headers.get('set-cookie') ?? '').split(';')[0] as string
}

const form = (oauth: OAuthServer, path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  oauth.handle(
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(body).toString(),
    }),
    undefined,
    INFO,
  )

async function register(oauth: OAuthServer, ip = INFO.ip): Promise<string | undefined> {
  const reg = await oauth.handle(
    new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'App', redirect_uris: [REDIRECT] }),
    }),
    undefined,
    { ip, secure: true },
  )
  return ((await reg.json()) as { client_id?: string }).client_id
}

/** Registration (unless `client` is given), consent and the code exchange: the client and its first tokens. */
async function connect(oauth: OAuthServer, cookie: string, client?: string) {
  const clientId = client ?? ((await register(oauth)) as string)
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
  })
  const page = await (
    await oauth.handle(new Request(`${ORIGIN}/oauth/authorize?${q}`, { headers: { cookie } }), undefined, INFO)
  ).text()
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(page)?.[1] as string
  const consent = await form(
    oauth,
    '/oauth/authorize',
    { pending: field('pending'), csrf: field('csrf'), decision: 'allow', scope: 'read' },
    { cookie, origin: ORIGIN },
  )
  const code = new URL(consent.headers.get('location') as string).searchParams.get('code') as string
  const tokens = (await (
    await form(oauth, '/oauth/token', {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
    })
  ).json()) as { access_token: string; refresh_token: string }
  return { clientId, ...tokens }
}

/** Whether a client is still registered: an authorize request for it gets the sign-in page, not "Unknown client". */
async function registered(oauth: OAuthServer, clientId: string): Promise<boolean> {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT })
  const page = await (await oauth.handle(new Request(`${ORIGIN}/oauth/authorize?${q}`), undefined, INFO)).text()
  return !page.includes('Unknown client')
}

describe('a flood past the memory KV cap', () => {
  test('signs nobody out and loses no OAuth token or client', async () => {
    const { web, oauth, flood } = world()
    const cookie = await signIn(web)
    const app = await connect(oauth, cookie)
    const signedIn = async () => (await web.verifyRequest(new Request(`${ORIGIN}/x`, { headers: { cookie } }))).ok
    const tokenLive = async (token: string) => (await oauth.verifyAccessToken(token, RESOURCE)) !== null
    assert.ok(await signedIn())
    assert.ok(await tokenLive(app.access_token))

    await flood(50_000)
    assert.ok(await signedIn(), 'the web session outlives a 50k failed-login flood')
    assert.ok(await tokenLive(app.access_token), 'the access token too')
    assert.ok(await registered(oauth, app.clientId), 'and the client')

    for (let i = 0; i < 110_000; i++) await kv.set(`junk:${i}`, 'x', 60)
    assert.ok(await signedIn(), 'and a flood of any evictable keys')
    assert.ok(await tokenLive(app.access_token))
    assert.ok(await registered(oauth, app.clientId))
    const refreshed = (await (
      await form(oauth, '/oauth/token', {
        grant_type: 'refresh_token',
        refresh_token: app.refresh_token,
        client_id: app.clientId,
      })
    ).json()) as { access_token?: string }
    assert.ok(refreshed.access_token && (await tokenLive(refreshed.access_token)), 'the refresh token works')
  })
})

describe('kept sessions stay bounded per user', () => {
  test('the 51st session of a user drops that user’s oldest only', async () => {
    const { sessions } = world()
    const open = (principal: typeof f.alice) =>
      sessions.create(
        { principal: principal.id, username: principal.name, credential: 'password', mechanism: 'x' },
        'cookie',
      )
    const bob = await open(f.bob)
    const alice = []
    for (let i = 0; i < 51; i++) {
      alice.push(await open(f.alice))
      now += 1000
    }
    const live = async (token: string) => (await sessions.get(token, undefined, false)) !== null
    assert.equal(await live((alice[0] as { token: string }).token), false, 'the oldest is gone')
    for (const s of alice.slice(1)) assert.ok(await live(s.token))
    assert.ok(await live(bob.token), 'another user keeps theirs')
    // a signed-out session leaves the index before a live one is ended
    await sessions.revoke((alice[10] as { token: string }).token)
    const next = await open(f.alice)
    for (const s of [...alice.slice(1, 10), ...alice.slice(11), next]) assert.ok(await live(s.token))
  })
})

describe('kept OAuth state stays bounded', () => {
  test('a grant keeps 4 code exchanges; a refresh keeps the access token before it', async () => {
    const { web, oauth } = world()
    const cookie = await signIn(web)
    const first = await connect(oauth, cookie)
    const later = []
    for (let i = 0; i < 4; i++) later.push(await connect(oauth, cookie, first.clientId))
    const live = async (access: string) => (await oauth.verifyAccessToken(access, RESOURCE)) !== null
    const refresh = async (token: string) =>
      (await (
        await form(oauth, '/oauth/token', {
          grant_type: 'refresh_token',
          refresh_token: token,
          client_id: first.clientId,
        })
      ).json()) as { access_token?: string; refresh_token?: string; error?: string }
    assert.equal(await live(first.access_token), false, 'the fifth exchange ended the first')
    assert.equal((await refresh(first.refresh_token)).error, 'invalid_grant')
    for (const c of later) assert.ok(await live(c.access_token))

    const chain = later[3] as { access_token: string; refresh_token: string }
    const r1 = await refresh(chain.refresh_token)
    assert.ok(await live(chain.access_token), 'the access token before the refresh still works')
    const r2 = await refresh(r1.refresh_token as string)
    assert.equal(await live(chain.access_token), false, 'the one before that does not')
    assert.ok(await live(r1.access_token as string))
    assert.ok(await live(r2.access_token as string))
    for (const c of later.slice(0, 3)) assert.ok(await live(c.access_token), 'other exchanges are untouched')
  })

  test('client registration is limited per source prefix, with no server-wide cap', async () => {
    const { web, oauth } = world()
    const cookie = await signIn(web)
    const before = await connect(oauth, cookie)
    // 20 per /24 (IPv4) or /56 (IPv6) an hour: the 21st from another address of the prefix is refused
    for (let i = 0; i < 20; i++) assert.match((await register(oauth, `198.51.100.${i + 1}`)) ?? '', /^hkc_/)
    const refused = await oauth.handle(
      new Request(`${ORIGIN}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [REDIRECT] }),
      }),
      undefined,
      { ip: '198.51.100.200', secure: true },
    )
    assert.equal(refused.status, 429)
    for (let i = 0; i < 20; i++) assert.match((await register(oauth, `2001:db8:1:${i.toString(16)}::1`)) ?? '', /^hkc_/)
    assert.equal(await register(oauth, '2001:db8:1:ff::1'), undefined, 'the same /56')
    // 100k registrations from 5,000 prefixes: unused clients are evictable, so nobody else is refused
    for (let p = 0; p < 5000; p++)
      for (let i = 0; i < 20; i++) await register(oauth, `2001:db8:${(p >> 8) + 16}:${(p & 255) << 8}::${i + 1}`)
    const app = await connect(oauth, cookie)
    assert.ok(await oauth.verifyAccessToken(app.access_token, RESOURCE), 'a new client registers and connects')
    assert.ok(await oauth.verifyAccessToken(before.access_token, RESOURCE), 'a connected client is kept')
    assert.ok(await registered(oauth, before.clientId))
  })

  test('a client nobody connected is dropped after a day; a connected one stays', async () => {
    const { web, oauth } = world()
    const cookie = await signIn(web)
    const idle = (await register(oauth)) as string
    const used = (await connect(oauth, cookie)).clientId
    now += 86_400_000 + 1000
    assert.equal(await registered(oauth, idle), false)
    assert.equal(await registered(oauth, used), true)
  })
})
