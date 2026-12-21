import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { type AuthService, canonicalResource, createAuthService, oauthServiceRef, validRedirectUri } from '#auth'
import { createConfigLoader } from '@haraka/config/schema'
import { kvServiceRef, type PrincipalId, ServiceRegistry, type TenantId } from 'haraka/core'
import { createMemoryKv, type MemoryKv } from 'haraka/ban'
import { ctx, testLog } from './support.ts'

const BASE = 'https://mail.example.com'
const RESOURCE = `${BASE}/mcp`
const REDIRECT = 'http://127.0.0.1:33418/callback'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-oauth-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

describe('OAuth 2.1 authorization server', () => {
  let svc: AuthService
  let now = Date.parse('2026-11-30T12:00:00Z')
  // the one-process store, whose entry cap a flood of counters reaches
  const kv: MemoryKv = createMemoryKv({ now: () => now, monotonic: () => now })
  after(() => kv.close())
  const cimd = new Map<string, unknown>()

  /** The longest-prefix mount, as the shared HTTP listener picks it. */
  const send = (request: Request) => {
    const p = new URL(request.url).pathname
    const mount = svc.http
      .filter((m) => p === m.prefix || p.startsWith(`${m.prefix}/`))
      .sort((a, b) => b.prefix.length - a.prefix.length)[0]
    assert.ok(mount, `no mount for ${p}`)
    return mount.handle(request, undefined, { ip: '192.0.2.1', secure: true })
  }
  const form = (url: string, body: Record<string, string | string[]>, headers: Record<string, string> = {}) => {
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(body)) for (const x of [v].flat()) params.append(k, x)
    return send(
      new Request(`${BASE}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
        body: params.toString(),
      }),
    )
  }
  const login = async (username: string, password: string) => {
    const r = await send(
      new Request(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ username, password }),
      }),
    )
    assert.equal(r.status, 200)
    return (r.headers.get('set-cookie') ?? '').split(';')[0] as string
  }
  const register = async (redirect_uris = [REDIRECT]) => {
    const r = await send(
      new Request(`${BASE}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Test Client', redirect_uris, application_type: 'native' }),
      }),
    )
    assert.equal(r.status, 201)
    return ((await r.json()) as { client_id: string }).client_id
  }
  const authorizeUrl = (clientId: string, challenge: string, extra: Record<string, string> = {}) =>
    `${BASE}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'st4te',
      resource: RESOURCE,
      scope: 'mail:read mail:send',
      ...extra,
    })}`
  /** Consent page → the form fields it carries. */
  const consent = async (url: string, cookie: string) => {
    const page = await send(new Request(url, { headers: { cookie } }))
    const html = await page.text()
    assert.equal(page.status, 200, html)
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] as string
    return { html, pending: field('pending'), csrf: field('csrf') }
  }
  /** The whole browser part: consent, allow the given scopes, return the redirect. */
  const approve = async (clientId: string, cookie: string, challenge: string, scopes: string[], extra = {}) => {
    const c = await consent(authorizeUrl(clientId, challenge, extra), cookie)
    const r = await form(
      '/oauth/authorize',
      { pending: c.pending, csrf: c.csrf, decision: 'allow', scope: scopes },
      { cookie, origin: BASE },
    )
    assert.equal(r.status, 303)
    return new URL(r.headers.get('location') as string)
  }
  const exchange = async (clientId: string, code: string, verifier: string, extra = {}) =>
    form('/oauth/token', {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
      resource: RESOURCE,
      ...extra,
    })

  before(async () => {
    const { log } = testLog()
    const config = createConfigLoader(
      {
        kind: 'objects',
        objects: {
          auth: {
            main: { scrypt_cost: 10, scram_iterations: 4096 },
            bootstrap: { operator: 'root@example.com', password: 'operator-password' },
          },
        },
        env: false,
      },
      log,
    )
    const services = new ServiceRegistry()
    services.provide(kvServiceRef, kv)
    svc = await createAuthService(
      { config, log, services },
      {
        cwd: tmp,
        now: () => now,
        fetch: async (url) => {
          const doc = cimd.get(String(url))
          return doc === undefined ? new Response('no', { status: 404 }) : Response.json(doc)
        },
      },
    )
    await svc.start()
    const admin = svc.directory.admin
    assert.ok(admin)
    const alice = await admin.upsertPrincipal({
      kind: 'individual',
      name: 'alice@example.com',
      tenant: null as TenantId | null,
      account: null,
      emails: ['alice@example.com'],
      disabled: false,
    })
    await admin.setPassword(alice.id, 'alice-password')
    svc.oauth?.registerResource({
      path: '/mcp',
      name: 'Haraka MCP',
      scopes: { 'mail:read': 'Read mail', 'mail:send': 'Send mail', admin: 'Operate' },
      sensitive: ['mail:send', 'admin'],
      defaultScopes: ['mail:read'],
      allowScope: (p, s) => s !== 'admin' || (p.roles?.includes('operator') ?? false),
    })
  })
  after(() => svc.close())

  it('provides the service and its mounts', () => {
    assert.ok(svc.provides.some((p) => p.ref.id === oauthServiceRef.id))
    for (const prefix of ['/oauth', '/.well-known/oauth-authorization-server', '/api/v1/me/oauth', '/api/v1/oauth'])
      assert.ok(svc.http.some((m) => m.prefix === prefix))
  })

  it('publishes RFC 8414 metadata', async () => {
    const r = await send(new Request(`${BASE}/.well-known/oauth-authorization-server`))
    const m = (await r.json()) as Record<string, unknown>
    assert.equal(m.issuer, BASE)
    assert.equal(m.token_endpoint, `${BASE}/oauth/token`)
    assert.deepEqual(m.code_challenge_methods_supported, ['S256'])
    assert.equal(m.authorization_response_iss_parameter_supported, true)
    assert.equal(m.client_id_metadata_document_supported, true)
    assert.deepEqual(m.scopes_supported, ['mail:read', 'mail:send', 'admin'])
    assert.equal((await send(new Request(`${BASE}/oauth/token`, { method: 'OPTIONS' }))).status, 204)
    assert.equal((await send(new Request(`${BASE}/oauth/nope`))).status, 404)
  })

  it('runs the code flow with PKCE, refresh rotation, grant listing and revocation', async () => {
    const clientId = await register()
    const { verifier, challenge } = pkce()
    const anonymous = await send(new Request(authorizeUrl(clientId, challenge)))
    const signIn = await anonymous.text()
    // no own names here: the page names the resource by its own name
    assert.match(signIn, /<h1>Sign in to Haraka MCP<\/h1>/)
    assert.match(signIn, /to authorize <b>Test Client<\/b>/)
    assert.match(anonymous.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)
    assert.doesNotMatch(anonymous.headers.get('content-security-policy') ?? '', /form-action/)
    // no-referrer would make browsers send `Origin: null` on the consent POST (found in Chromium)
    assert.equal(anonymous.headers.get('referrer-policy'), 'same-origin')
    assert.match(signIn, /\[hidden\]\{display:none\}/)
    const cookie = await login('alice@example.com', 'alice-password')
    const c = await consent(authorizeUrl(clientId, challenge), cookie)
    assert.match(c.html, /value="mail:read" checked/)
    assert.match(c.html, /value="mail:send" >/)
    const redirect = await approve(clientId, cookie, challenge, ['mail:read', 'mail:send'])
    assert.equal(redirect.origin + redirect.pathname, REDIRECT)
    assert.equal(redirect.searchParams.get('state'), 'st4te')
    assert.equal(redirect.searchParams.get('iss'), BASE)
    const code = redirect.searchParams.get('code') as string

    const bad = await exchange(clientId, code, pkce().verifier)
    assert.equal(((await bad.json()) as { error: string }).error, 'invalid_grant')
    const missingRedirCode = (await approve(clientId, cookie, challenge, ['mail:read'])).searchParams.get(
      'code',
    ) as string
    const missingRedir = await form('/oauth/token', {
      grant_type: 'authorization_code',
      code: missingRedirCode,
      client_id: clientId,
      code_verifier: verifier,
    })
    assert.equal(((await missingRedir.json()) as { error: string }).error, 'invalid_grant')
    const both = await approve(clientId, cookie, challenge, ['mail:read', 'mail:send'])
    assert.equal((await exchange(clientId, both.searchParams.get('code') as string, verifier)).status, 200)
    const again = await approve(clientId, cookie, challenge, ['mail:read'])
    const tokens = (await (await exchange(clientId, again.searchParams.get('code') as string, verifier)).json()) as {
      access_token: string
      refresh_token: string
      scope: string
      expires_in: number
    }
    assert.equal(tokens.scope, 'mail:read mail:send', "a later, narrower consent keeps the grant's scopes")
    assert.equal(tokens.expires_in, 3600)

    const oauth = svc.oauth
    assert.ok(oauth)
    const v = await oauth.verifyAccessToken(tokens.access_token, RESOURCE)
    assert.equal(v?.principal.name, 'alice@example.com')
    assert.deepEqual(v?.scopes, ['mail:read', 'mail:send'])
    assert.equal(await oauth.verifyAccessToken(tokens.access_token, `${BASE}/other`), null)
    assert.equal(await oauth.verifyAccessToken('hka_nope', RESOURCE), null)
    assert.ok(await oauth.verifyAccessToken(tokens.access_token, 'HTTPS://MAIL.EXAMPLE.COM/mcp/'))

    const refreshed = (await (
      await form('/oauth/token', {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
        scope: 'mail:read',
      })
    ).json()) as { access_token: string; refresh_token: string; scope: string }
    assert.equal(refreshed.scope, 'mail:read')
    assert.deepEqual((await oauth.verifyAccessToken(refreshed.access_token, RESOURCE))?.scopes, ['mail:read'])
    const wider = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: refreshed.refresh_token,
      client_id: clientId,
      scope: 'admin',
    })
    assert.equal(((await wider.json()) as { error: string }).error, 'invalid_scope')

    const grants = await send(new Request(`${BASE}/api/v1/me/oauth/grants`, { headers: { cookie } }))
    const list = ((await grants.json()) as { grants: { id: string; client: string; scopes: string[] }[] }).grants
    assert.equal(list.length, 1)
    assert.equal(list[0]?.client, 'Test Client')
    const del = await send(
      new Request(`${BASE}/api/v1/me/oauth/grants/${list[0]?.id}`, {
        method: 'DELETE',
        headers: { cookie, origin: BASE, 'x-csrf-token': c.csrf },
      }),
    )
    assert.equal(del.status, 204)
    assert.equal(await oauth.verifyAccessToken(tokens.access_token, RESOURCE), null)
    assert.equal(
      (
        await send(
          new Request(`${BASE}/api/v1/me/oauth/grants/${list[0]?.id}`, {
            method: 'DELETE',
            headers: { cookie, origin: BASE, 'x-csrf-token': c.csrf },
          }),
        )
      ).status,
      404,
    )
    assert.equal(
      (
        await send(
          new Request(`${BASE}/api/v1/me/oauth/grants/%ZZ`, {
            method: 'DELETE',
            headers: { cookie, origin: BASE, 'x-csrf-token': c.csrf },
          }),
        )
      ).status,
      404,
    )
  })

  it('binds tokens only to resources on this server', async () => {
    const clientId = await register()
    const { challenge } = pkce()
    const cookie = await login('alice@example.com', 'alice-password')
    // a malicious MCP server names this server as its authorization server and its own URL as the resource
    for (const resource of [
      'https://evil.example/mcp',
      'http://mail.example.com/mcp',
      'https://mail.example.com:8443/mcp',
    ]) {
      // an error before consent is a page, never a redirect (RFC 9700 §4.11.2)
      const r = await send(new Request(authorizeUrl(clientId, challenge, { resource }), { headers: { cookie } }))
      assert.equal(r.status, 400, resource)
      assert.equal(r.headers.get('location'), null, resource)
      assert.match(await r.text(), /\(invalid_target\)/, resource)
    }
    const own = await send(new Request(authorizeUrl(clientId, challenge), { headers: { cookie } }))
    assert.equal(own.status, 200)
  })

  it('a replayed code or refresh token ends the grant', async () => {
    const oauth = svc.oauth
    assert.ok(oauth)
    const clientId = await register()
    const cookie = await login('alice@example.com', 'alice-password')
    const tokensOf = async (r: Response) =>
      (await r.json()) as { access_token: string; refresh_token: string; error?: string }
    // a code used twice: the second exchange fails and the tokens of the first stop working
    const first = pkce()
    const code = (await approve(clientId, cookie, first.challenge, ['mail:read'])).searchParams.get('code') as string
    const issued = await tokensOf(await exchange(clientId, code, first.verifier))
    assert.ok(await oauth.verifyAccessToken(issued.access_token, RESOURCE))
    assert.equal((await tokensOf(await exchange(clientId, code, first.verifier))).error, 'invalid_grant')
    assert.equal(await oauth.verifyAccessToken(issued.access_token, RESOURCE), null)
    // a rotated refresh token used again: the thief's and the client's tokens stop
    const second = pkce()
    const code2 = (await approve(clientId, cookie, second.challenge, ['mail:read'])).searchParams.get('code') as string
    const t1 = await tokensOf(await exchange(clientId, code2, second.verifier))
    const refresh = (token: string) =>
      form('/oauth/token', { grant_type: 'refresh_token', refresh_token: token, client_id: clientId })
    const t2 = await tokensOf(await refresh(t1.refresh_token))
    assert.ok(await oauth.verifyAccessToken(t2.access_token, RESOURCE))
    assert.equal((await tokensOf(await refresh(t1.refresh_token))).error, 'invalid_grant')
    assert.equal(await oauth.verifyAccessToken(t2.access_token, RESOURCE), null)
    assert.equal((await tokensOf(await refresh(t2.refresh_token))).error, 'invalid_grant')
    assert.equal((await tokensOf(await refresh('hkr_never-issued'))).error, 'invalid_grant')
  })

  it('lists every grant when two consents finish at the same time', async () => {
    const oauth = svc.oauth
    assert.ok(oauth)
    const cookie = await login('alice@example.com', 'alice-password')
    const flows = await Promise.all(
      [await register(), await register()].map(async (clientId) => {
        const { verifier, challenge } = pkce()
        const code = (await approve(clientId, cookie, challenge, ['mail:read'])).searchParams.get('code') as string
        return { clientId, code, verifier }
      }),
    )
    const principal = (await svc.directory.lookup('alice@example.com'))?.id as PrincipalId
    const before = (await oauth.listGrants(principal)).length
    await Promise.all(flows.map((f) => exchange(f.clientId, f.code, f.verifier)))
    const listed = (await oauth.listGrants(principal)).map((g) => g.clientId)
    assert.equal(listed.length, before + 2)
    for (const f of flows) assert.ok(listed.includes(f.clientId))
  })

  it('a credential change ends the grant: access, refresh and the connected-apps list', async () => {
    const oauth = svc.oauth
    assert.ok(oauth)
    const clientId = await register()
    const cookie = await login('alice@example.com', 'alice-password')
    const { verifier, challenge } = pkce()
    const code = (await approve(clientId, cookie, challenge, ['mail:read'])).searchParams.get('code') as string
    const issued = (await (await exchange(clientId, code, verifier)).json()) as {
      access_token: string
      refresh_token: string
    }
    const verified = await oauth.verifyAccessToken(issued.access_token, RESOURCE)
    assert.ok(verified)
    const principal = verified.principal.id
    assert.equal((await oauth.listGrants(principal)).length > 0, true)
    // the app password class: revoking one app password leaves grants alone
    await svc.webAuth.credentials.changed(principal, 'app-password')
    assert.ok(await oauth.verifyAccessToken(issued.access_token, RESOURCE))
    await svc.webAuth.credentials.changed(principal, 'password')
    assert.equal(await oauth.verifyAccessToken(issued.access_token, RESOURCE), null)
    const refreshed = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: issued.refresh_token,
      client_id: clientId,
    })
    assert.equal(((await refreshed.json()) as { error: string }).error, 'invalid_grant')
    assert.deepEqual(await oauth.listGrants(principal), [])
    // a new consent after the change makes a working grant
    const fresh = pkce()
    const cookie2 = await login('alice@example.com', 'alice-password')
    const code2 = (await approve(clientId, cookie2, fresh.challenge, ['mail:read'])).searchParams.get('code') as string
    const again = (await (await exchange(clientId, code2, fresh.verifier)).json()) as { access_token: string }
    assert.ok(await oauth.verifyAccessToken(again.access_token, RESOURCE))
  })

  it('a flood of counters removes no grant and no revocation', async () => {
    const oauth = svc.oauth
    assert.ok(oauth)
    const clientId = await register()
    const { verifier, challenge } = pkce()
    const cookie = await login('alice@example.com', 'alice-password')
    const code = (await approve(clientId, cookie, challenge, ['mail:read'])).searchParams.get('code') as string
    const issued = (await (await exchange(clientId, code, verifier)).json()) as { access_token: string }
    const principal = (await oauth.verifyAccessToken(issued.access_token, RESOURCE))?.principal.id as PrincipalId
    // an IMAP login holds its credential generation in memory: only the stored generation can end it
    const imap = await svc.sasl.verifyPassword('root@example.com', 'operator-password', ctx())
    assert.ok(imap.ok)
    const root = imap.identity.principal
    await svc.webAuth.credentials.changed(root, 'sign-out-everywhere')
    for (let i = 0; i < 200_000; i++) await kv.incr(`ban:fail:user:flood${i}`, 1, 3600)
    const listed = (await oauth.listGrants(principal)).find((g) => g.clientId === clientId)
    assert.ok(listed)
    assert.equal(await svc.sasl.holds?.(imap.identity), false)
    assert.equal(await oauth.revokeGrant(principal, listed.id), true)
  })

  it('a consent request answers only to the session it was shown to', async () => {
    const clientId = await register()
    const { challenge } = pkce()
    const alice = await login('alice@example.com', 'alice-password')
    const shown = await consent(authorizeUrl(clientId, challenge), alice)
    const root = await login('root@example.com', 'operator-password')
    const rootCsrf = (await consent(authorizeUrl(clientId, challenge), root)).csrf
    const r = await form(
      '/oauth/authorize',
      { pending: shown.pending, csrf: rootCsrf, decision: 'allow', scope: ['mail:read'] },
      { cookie: root, origin: BASE },
    )
    assert.equal(r.status, 403)
    assert.equal(r.headers.get('location'), null)
  })

  it('limits unauthenticated registrations per source prefix', async () => {
    const reg = (ip: string) =>
      svc.oauth?.handle(
        new Request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ redirect_uris: [REDIRECT] }),
        }),
        undefined,
        { ip, secure: true },
      )
    for (let i = 0; i < 20; i++) assert.equal((await reg('198.51.100.9'))?.status, 201)
    assert.equal((await reg('198.51.100.9'))?.status, 429)
    assert.equal((await reg('198.51.100.10'))?.status, 429, 'the same /24')
    assert.equal((await reg('198.51.101.10'))?.status, 201)
    const long = await svc.oauth?.handle(
      new Request(`${BASE}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [`https://a.example/${'x'.repeat(2000)}`] }),
      }),
    )
    assert.equal(long?.status, 400)
  })

  it('refuses bad authorization requests without redirecting anywhere', async () => {
    const clientId = await register()
    const { challenge } = pkce()
    const cookie = await login('alice@example.com', 'alice-password')
    const page = async (url: string) => {
      const r = await send(new Request(url, { headers: { cookie } }))
      return { status: r.status, location: r.headers.get('location'), text: await r.text() }
    }
    assert.match((await page(authorizeUrl('hkc_unknown', challenge))).text, /Unknown client/)
    assert.match(
      (await page(authorizeUrl(clientId, challenge, { redirect_uri: 'https://evil.example/cb' }))).text,
      /redirect URI/,
    )
    const errorOf = async (extra: Record<string, string>) => {
      const r = await page(authorizeUrl(clientId, challenge, extra))
      assert.equal(r.location, null, 'an error before consent never redirects (RFC 9700 §4.11.2)')
      assert.equal(r.status, 400)
      return /\((\w+)\)<\/p>/.exec(r.text)?.[1]
    }
    assert.equal(await errorOf({ response_type: 'token' }), 'unsupported_response_type')
    assert.equal(await errorOf({ code_challenge_method: 'plain' }), 'invalid_request')
    assert.equal(await errorOf({ resource: 'https://other.example/x' }), 'invalid_target')
    assert.equal(await errorOf({ scope: 'mail:read bogus' }), 'invalid_scope')
    assert.equal(await errorOf({ scope: 'admin' }), 'invalid_scope', 'admin needs the operator role')
    const loopbackPort = await page(
      authorizeUrl(clientId, challenge, { redirect_uri: 'http://127.0.0.1:5999/callback' }),
    )
    assert.equal(loopbackPort.status, 200, 'RFC 8252: any loopback port')
    const dropped = await page(authorizeUrl(clientId, challenge, { scope: 'mail:read admin' }))
    assert.match(dropped.text, /Not available to you: admin/)
    const noResource = await page(authorizeUrl(clientId, challenge, { resource: '' }).replace('&resource=', '&x='))
    assert.equal(noResource.status, 200, 'the only resource is the default')

    const c = await consent(authorizeUrl(clientId, challenge), cookie)
    const deny = await form(
      '/oauth/authorize',
      { pending: c.pending, csrf: c.csrf, decision: 'deny' },
      { cookie, origin: BASE },
    )
    assert.equal(new URL(deny.headers.get('location') as string).searchParams.get('error'), 'access_denied')
    const c2 = await consent(authorizeUrl(clientId, challenge), cookie)
    const none = await form(
      '/oauth/authorize',
      { pending: c2.pending, csrf: c2.csrf, decision: 'allow' },
      { cookie, origin: BASE },
    )
    assert.equal(new URL(none.headers.get('location') as string).searchParams.get('error'), 'access_denied')
    const c3 = await consent(authorizeUrl(clientId, challenge), cookie)
    assert.equal(
      (
        await form(
          '/oauth/authorize',
          { pending: c3.pending, csrf: 'wrong', decision: 'allow' },
          { cookie, origin: BASE },
        )
      ).status,
      403,
    )
    assert.equal(
      (
        await form(
          '/oauth/authorize',
          { pending: c3.pending, csrf: c3.csrf, decision: 'allow' },
          { cookie, origin: 'https://evil.example' },
        )
      ).status,
      403,
    )
    assert.equal(
      (await form('/oauth/authorize', { pending: 'gone', csrf: c3.csrf, decision: 'allow' }, { cookie, origin: BASE }))
        .status,
      400,
    )
  })

  it('validates registrations, token requests and revocation', async () => {
    const reg = (body: unknown) =>
      send(
        new Request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
    assert.equal((await reg({ redirect_uris: [] })).status, 400)
    assert.equal((await reg({ redirect_uris: ['http://evil.example/cb'] })).status, 400)
    assert.equal((await reg({ redirect_uris: [REDIRECT], grant_types: ['client_credentials'] })).status, 400)
    assert.equal((await reg({ redirect_uris: ['cursor://anysphere.cursor-retrieval/oauth/callback'] })).status, 201)
    const tokenError = async (body: Record<string, string>) =>
      ((await (await form('/oauth/token', body)).json()) as { error: string }).error
    assert.equal(await tokenError({ grant_type: 'password', client_id: 'x' }), 'unsupported_grant_type')
    assert.equal(await tokenError({ grant_type: 'authorization_code', client_id: 'x' }), 'invalid_request')
    assert.equal(await tokenError({ grant_type: 'authorization_code', client_id: 'x', code: 'nope' }), 'invalid_grant')
    assert.equal(
      await tokenError({ grant_type: 'refresh_token', client_id: 'x', refresh_token: 'nope' }),
      'invalid_grant',
    )

    const clientId = await register()
    const { verifier, challenge } = pkce()
    const cookie = await login('alice@example.com', 'alice-password')
    const code = async () =>
      (await approve(clientId, cookie, challenge, ['mail:read'])).searchParams.get('code') as string
    assert.equal(
      ((await (await exchange('hkc_other', await code(), verifier)).json()) as { error: string }).error,
      'invalid_grant',
    )
    assert.equal(
      (
        (await (await exchange(clientId, await code(), verifier, { redirect_uri: 'http://127.0.0.1:1/x' })).json()) as {
          error: string
        }
      ).error,
      'invalid_grant',
    )
    assert.equal(
      (
        (await (await exchange(clientId, await code(), verifier, { resource: `${BASE}/x` })).json()) as {
          error: string
        }
      ).error,
      'invalid_target',
    )
    const t = (await (await exchange(clientId, await code(), verifier)).json()) as {
      access_token: string
      refresh_token: string
    }
    const oauth = svc.oauth
    assert.ok(oauth)
    assert.equal((await form('/oauth/revoke', { token: t.access_token })).status, 200)
    assert.equal(await oauth.verifyAccessToken(t.access_token, RESOURCE), null)
    const t2 = (await (await exchange(clientId, await code(), verifier)).json()) as {
      access_token: string
      refresh_token: string
    }
    assert.ok(await oauth.verifyAccessToken(t2.access_token, RESOURCE))
    await form('/oauth/revoke', { token: t2.refresh_token })
    assert.equal(
      await oauth.verifyAccessToken(t2.access_token, RESOURCE),
      null,
      'revoking the refresh token ends the grant',
    )
  })

  it('accepts client ID metadata documents from public https hosts only', async () => {
    const url = 'https://client.example/oauth/metadata.json'
    cimd.set(url, { client_id: url, client_name: 'Doc Client', redirect_uris: [REDIRECT] })
    cimd.set('https://client.example/wrong.json', {
      client_id: 'https://client.example/other',
      redirect_uris: [REDIRECT],
    })
    const { challenge } = pkce()
    const cookie = await login('alice@example.com', 'alice-password')
    const ok = await consent(authorizeUrl(url, challenge), cookie)
    assert.match(ok.html, /Doc Client wants to use Haraka MCP/)
    const refused = async (id: string) =>
      (await send(new Request(authorizeUrl(id, challenge), { headers: { cookie } }))).status
    assert.equal(await refused('https://client.example/wrong.json'), 400)
    assert.equal(await refused('https://client.example/missing.json'), 400)
    assert.equal(await refused('https://client.example/'), 400)
    cimd.set('https://client.example/secret.json', {
      client_id: 'https://client.example/secret.json',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'private_key_jwt',
    })
    assert.equal(await refused('https://client.example/secret.json'), 400)
    cimd.set('https://client.example/throws.json', 'not json')
    assert.equal(await refused('https://client.example/throws.json'), 400)
    cimd.set('https://client.example/huge.json', {
      client_id: 'https://client.example/huge.json',
      redirect_uris: [REDIRECT],
      pad: 'x'.repeat(70_000),
    })
    assert.equal(await refused('https://client.example/huge.json'), 400)
    cimd.delete(url)
    const cached = await consent(authorizeUrl(url, challenge), cookie)
    assert.match(cached.html, /Doc Client/, 'served from the cache')
    cimd.set('https://client.example/missing.json', {
      client_id: 'https://client.example/missing.json',
      redirect_uris: [REDIRECT],
    })
    assert.equal(await refused('https://client.example/missing.json'), 400, 'a miss is cached for a while')
    now += 301_000
    assert.equal(
      (await send(new Request(authorizeUrl('https://client.example/missing.json', challenge), { headers: { cookie } })))
        .status,
      200,
    )
  })

  it("lets operators list and revoke any principal's grants", async () => {
    const root = await login('root@example.com', 'operator-password')
    const alice = await svc.directory.lookup('alice@example.com')
    const listed = await send(
      new Request(`${BASE}/api/v1/oauth/grants?principal=${alice?.id}`, { headers: { cookie: root } }),
    )
    assert.equal(listed.status, 200)
    const user = await login('alice@example.com', 'alice-password')
    assert.equal(
      (await send(new Request(`${BASE}/api/v1/oauth/grants?principal=${alice?.id}`, { headers: { cookie: user } })))
        .status,
      403,
    )
    assert.equal((await send(new Request(`${BASE}/api/v1/oauth/grants`))).status, 401)
    assert.equal((await send(new Request(`${BASE}/api/v1/me/oauth/other`, { headers: { cookie: user } }))).status, 404)
  })

  it('ends tokens of disabled accounts, touches grants hourly, and maps bad bodies', async () => {
    const clientId = await register()
    const { verifier, challenge } = pkce()
    const cookie = await login('alice@example.com', 'alice-password')
    const redirect = await approve(clientId, cookie, challenge, ['mail:read'])
    const t = (await (await exchange(clientId, redirect.searchParams.get('code') as string, verifier)).json()) as {
      access_token: string
      refresh_token: string
    }
    const oauth = svc.oauth
    assert.ok(oauth)
    now += 2 * 3_600_000
    const touched = await oauth.verifyAccessToken(t.access_token, RESOURCE)
    assert.equal(touched?.grant.lastUsedAt, touched?.grant.createdAt, 'the returned grant is the one read')
    const mismatch = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: t.refresh_token,
      client_id: clientId,
      resource: `${BASE}/other`,
    })
    assert.equal(((await mismatch.json()) as { error: string }).error, 'invalid_target')
    const r2 = await approve(clientId, cookie, challenge, ['mail:read'])
    const t2 = (await (await exchange(clientId, r2.searchParams.get('code') as string, verifier)).json()) as {
      access_token: string
      refresh_token: string
    }
    const alice = await svc.directory.lookup('alice@example.com')
    assert.ok(alice)
    await svc.directory.admin?.upsertPrincipal({ ...alice, disabled: true })
    assert.equal(await oauth.verifyAccessToken(t2.access_token, RESOURCE), null)
    const refused = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: t2.refresh_token,
      client_id: clientId,
    })
    assert.equal(((await refused.json()) as { error: string }).error, 'invalid_grant')
    await svc.directory.admin?.upsertPrincipal({ ...alice, disabled: false })
    const text = await send(
      new Request(`${BASE}/oauth/token`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' }),
    )
    assert.equal(((await text.json()) as { error: string }).error, 'invalid_request')
    const noClient = await send(new Request(`${BASE}/oauth/authorize?response_type=code`))
    assert.equal(noClient.status, 400)
  })

  it('checks redirect URIs and canonical resources', () => {
    assert.equal(validRedirectUri('https://claude.ai/api/mcp/auth_callback'), true)
    assert.equal(validRedirectUri('http://localhost:6274/oauth/callback'), true)
    assert.equal(validRedirectUri('http://[::1]:80/cb'), true)
    assert.equal(validRedirectUri('http://example.com/cb'), false)
    assert.equal(validRedirectUri('javascript:alert(1)'), false)
    assert.equal(validRedirectUri('https://x.example/cb#frag'), false)
    assert.equal(validRedirectUri('not a uri'), false)
    assert.equal(canonicalResource('HTTPS://Mail.Example.com/mcp/'), 'https://mail.example.com/mcp')
    assert.equal(canonicalResource('https://mail.example.com/mcp#x'), null)
    assert.equal(canonicalResource('ftp://x/y'), null)
    assert.equal(canonicalResource('nope'), null)
    now += 1
  })

  describe('mail history window', () => {
    before(() => {
      svc.oauth?.registerResource({
        path: '/history',
        name: 'Haraka MCP',
        scopes: { 'mail:read': 'Read mail' },
        defaultScopes: ['mail:read'],
        history: true,
      })
    })
    const HISTORY = `${BASE}/history`
    const AT_HISTORY = { resource: HISTORY, scope: 'mail:read' }
    const consentWith = async (clientId: string, cookie: string, challenge: string, history?: string) => {
      const c = await consent(authorizeUrl(clientId, challenge, AT_HISTORY), cookie)
      return form(
        '/oauth/authorize',
        { pending: c.pending, csrf: c.csrf, decision: 'allow', scope: 'mail:read', ...(history ? { history } : {}) },
        { cookie, origin: BASE },
      )
    }
    /** The whole flow for the history resource; the grant the token verifies to. */
    const connectWith = async (clientId: string, cookie: string, history: string) => {
      const { verifier, challenge } = pkce()
      const r = await consentWith(clientId, cookie, challenge, history)
      assert.equal(r.status, 303, await r.clone().text())
      const code = new URL(r.headers.get('location') as string).searchParams.get('code') as string
      const tokens = (await (await exchange(clientId, code, verifier, { resource: HISTORY })).json()) as {
        access_token: string
        refresh_token: string
      }
      const verified = await svc.oauth?.verifyAccessToken(tokens.access_token, HISTORY)
      assert.ok(verified)
      return { grant: verified.grant, tokens }
    }

    it('shows a select with 90 days preselected, only for a resource that asks', async () => {
      const clientId = await register()
      const cookie = await login('alice@example.com', 'alice-password')
      const c = await consent(authorizeUrl(clientId, pkce().challenge, AT_HISTORY), cookie)
      assert.match(c.html, /How much history can it see\?/)
      const options = [...c.html.matchAll(/<option value="([^"]+)"( selected)?>([^<]+)</g)].map((m) => [
        m[1],
        !!m[2],
        m[3],
      ])
      assert.deepEqual(options, [
        ['7', false, 'Last 7 days'],
        ['30', false, 'Last 30 days'],
        ['90', true, 'Last 90 days'],
        ['365', false, 'Last year'],
        ['all', false, 'Everything'],
      ])
      const plain = await consent(authorizeUrl(clientId, pkce().challenge), cookie)
      assert.doesNotMatch(plain.html, /name="history"/)
    })

    it('stores each allowed choice on the grant, and nothing for everything', async () => {
      const clientId = await register()
      const cookie = await login('alice@example.com', 'alice-password')
      for (const [value, days] of [
        ['7', 7],
        ['30', 30],
        ['90', 90],
        ['365', 365],
      ] as const)
        assert.equal((await connectWith(clientId, cookie, value)).grant.historyDays, days, value)
      const all = (await connectWith(clientId, cookie, 'all')).grant
      assert.equal('historyDays' in all, false, 'a re-consent to everything lifts an earlier limit')
      const narrowed = (await connectWith(clientId, cookie, '30')).grant
      assert.equal(narrowed.historyDays, 30, 'the latest consent sets the window')
    })

    it('answers 400 to any other value, and to none, and still takes a denial without one', async () => {
      const clientId = await register()
      const cookie = await login('alice@example.com', 'alice-password')
      for (const bad of ['45', '0', '-7', '7.5', 'ALL', ' 90', '7 ', '']) {
        const r = await consentWith(clientId, cookie, pkce().challenge, bad)
        assert.equal(r.status, 400, JSON.stringify(bad))
      }
      assert.equal((await consentWith(clientId, cookie, pkce().challenge)).status, 400)
      const c = await consent(authorizeUrl(clientId, pkce().challenge, AT_HISTORY), cookie)
      const denied = await form(
        '/oauth/authorize',
        { pending: c.pending, csrf: c.csrf, decision: 'deny' },
        { cookie, origin: BASE },
      )
      assert.equal(denied.status, 303)
      assert.equal(new URL(denied.headers.get('location') as string).searchParams.get('error'), 'access_denied')
    })

    it('keeps the limit through a refresh, and lists it with the grants', async () => {
      const clientId = await register()
      const cookie = await login('alice@example.com', 'alice-password')
      const { tokens } = await connectWith(clientId, cookie, '30')
      const refreshed = (await (
        await form('/oauth/token', {
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: clientId,
        })
      ).json()) as { access_token: string }
      assert.equal((await svc.oauth?.verifyAccessToken(refreshed.access_token, HISTORY))?.grant.historyDays, 30)
      const listed = (await (
        await send(new Request(`${BASE}/api/v1/me/oauth/grants`, { headers: { cookie } }))
      ).json()) as {
        grants: { clientId: string; historyDays?: number }[]
      }
      assert.equal(listed.grants.find((g) => g.clientId === clientId)?.historyDays, 30)
    })

    it('verifies a grant without the field as unlimited, and lists it without one', async () => {
      const clientId = await register()
      const cookie = await login('alice@example.com', 'alice-password')
      const { verifier, challenge } = pkce()
      const code = (await approve(clientId, cookie, challenge, ['mail:read'])).searchParams.get('code') as string
      const tokens = (await (await exchange(clientId, code, verifier)).json()) as { access_token: string }
      const verified = await svc.oauth?.verifyAccessToken(tokens.access_token, RESOURCE)
      assert.equal(verified?.grant.historyDays, undefined)
      assert.equal('historyDays' in (verified?.grant ?? {}), false)
      const listed = (await (
        await send(new Request(`${BASE}/api/v1/me/oauth/grants`, { headers: { cookie } }))
      ).json()) as {
        grants: Record<string, unknown>[]
      }
      assert.ok(listed.grants.length > 0)
      assert.equal(listed.grants.find((g) => g.clientId === clientId)?.historyDays, undefined)
    })
  })
})

describe('OAuth server options', () => {
  it('honours issuer, and turns registration and client ID metadata documents off', async () => {
    const { log } = testLog()
    const dir = fs.mkdtempSync(path.join(tmp, 'opts-'))
    const config = createConfigLoader(
      {
        kind: 'objects',
        objects: {
          auth: {
            main: { scrypt_cost: 10, scram_iterations: 4096 },
            oauth: { issuer: 'https://id.example.com/', dynamic_registration: false, client_metadata_documents: false },
          },
        },
        env: false,
      },
      log,
    )
    const svc = await createAuthService({ config, log, services: new ServiceRegistry() }, { cwd: dir })
    try {
      const oauth = svc.oauth
      assert.ok(oauth)
      const meta = (await oauth
        .metadata(new Request(`${BASE}/.well-known/oauth-authorization-server`))
        .json()) as Record<string, unknown>
      assert.equal(meta.issuer, 'https://id.example.com')
      assert.equal(meta.registration_endpoint, undefined)
      assert.equal(meta.client_id_metadata_document_supported, false)
      const reg = await oauth.handle(
        new Request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"redirect_uris":["https://a.example/cb"]}',
        }),
      )
      assert.equal(reg.status, 403)
      const doc = await oauth.handle(
        new Request(`${BASE}/oauth/authorize?client_id=${encodeURIComponent('https://c.example/x.json')}`),
      )
      assert.equal(doc.status, 400)
    } finally {
      await svc.close()
    }
  })

  it('fetches client ID metadata documents from public addresses only by default', async () => {
    const { log } = testLog()
    const dir = fs.mkdtempSync(path.join(tmp, 'cimd-'))
    const config = createConfigLoader(
      { kind: 'objects', objects: { auth: { main: { scrypt_cost: 10, scram_iterations: 4096 } } }, env: false },
      log,
    )
    const svc = await createAuthService({ config, log, services: new ServiceRegistry() }, { cwd: dir })
    try {
      const doc = await svc.oauth?.handle(
        new Request(`${BASE}/oauth/authorize?client_id=${encodeURIComponent('https://127.0.0.1:1/x.json')}`),
      )
      assert.equal(doc?.status, 400)
    } finally {
      await svc.close()
    }
  })
})

describe('OAuth client ID metadata documents and SSRF', () => {
  it('never connects to a non-public address, whatever the URL spells', async () => {
    const { log } = testLog()
    const dir = fs.mkdtempSync(path.join(tmp, 'ssrf-'))
    const config = createConfigLoader(
      { kind: 'objects', objects: { auth: { main: { scrypt_cost: 10, scram_iterations: 4096 } } }, env: false },
      log,
    )
    let connections = 0
    const listener = net.createServer((s) => {
      connections += 1
      s.destroy()
    })
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
    const port = (listener.address() as net.AddressInfo).port
    const svc = await createAuthService({ config, log, services: new ServiceRegistry() }, { cwd: dir })
    try {
      const oauth = svc.oauth
      assert.ok(oauth)
      // a trailing dot, a NAT64 or 6to4 spelling of 127.0.0.1, and a name: none is a public host
      for (const host of ['localhost.', '[64:ff9b::7f00:1]', '[2002:7f00:1::1]', 'localhost.localdomain']) {
        const id = `https://${host}:${port}/client.json`
        const r = await oauth.handle(new Request(`${BASE}/oauth/authorize?client_id=${encodeURIComponent(id)}`))
        assert.equal(r.status, 400, host)
      }
      assert.equal(connections, 0)
    } finally {
      await svc.close()
      listener.close()
    }
  })

  it('rejects fragments and userinfo in loopback redirect_uri matching (RFC 6749 §3.1.2)', async () => {
    assert.equal(validRedirectUri('http://user@127.0.0.1:8080/cb'), false)
    assert.equal(validRedirectUri('https://user:pass@example.com/cb'), false)
    const { log } = testLog()
    const dir = fs.mkdtempSync(path.join(tmp, 'redir-'))
    const config = createConfigLoader(
      { kind: 'objects', objects: { auth: { main: { scrypt_cost: 10, scram_iterations: 4096 } } }, env: false },
      log,
    )
    const svc = await createAuthService({ config, log, services: new ServiceRegistry() }, { cwd: dir })
    try {
      const oauth = svc.oauth
      assert.ok(oauth)
      const reg = await oauth.handle(
        new Request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_name: 'native', redirect_uris: ['http://127.0.0.1/cb'] }),
        }),
      )
      assert.equal(reg.status, 201)
      const { client_id } = (await reg.json()) as { client_id: string }
      for (const bad of ['http://127.0.0.1:9999/cb#frag', 'http://evil@127.0.0.1:9999/cb']) {
        const res = await oauth.handle(
          new Request(
            `${BASE}/oauth/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(bad)}&response_type=code&code_challenge=abc&code_challenge_method=S256`,
          ),
        )
        assert.equal(res.status, 400, `must reject loopback redirect_uri ${bad}`)
      }
    } finally {
      await svc.close()
    }
  })
})

describe('OAuth pages name the server after the request’s host', () => {
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-oauth-hosts-'))
  const OTHER = 'https://other.example.com'
  let svc: AuthService

  /** The longest-prefix mount, as the shared HTTP listener picks it. */
  const send = (request: Request) => {
    const p = new URL(request.url).pathname
    const mount = svc.http
      .filter((m) => p === m.prefix || p.startsWith(`${m.prefix}/`))
      .sort((a, b) => b.prefix.length - a.prefix.length)[0]
    assert.ok(mount, `no mount for ${p}`)
    return mount.handle(request, undefined, { ip: '192.0.2.1', secure: true })
  }
  const authorizeUrlFor = (origin: string, clientId: string, extra: Record<string, string> = {}) =>
    `${origin}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
      ...extra,
    })}`
  const authorize = (origin: string, clientId: string, extra: Record<string, string> = {}) =>
    send(new Request(authorizeUrlFor(origin, clientId, extra)))

  before(async () => {
    const { log } = testLog()
    const config = createConfigLoader(
      {
        kind: 'objects',
        objects: {
          auth: {
            main: { scrypt_cost: 10, scram_iterations: 4096 },
            bootstrap: { operator: 'root@example.com', password: 'operator-password' },
          },
        },
        env: false,
      },
      log,
    )
    // as the composed server passes them: config/me, the certificates' names, the local domains
    svc = await createAuthService(
      { config, log, services: new ServiceRegistry(), ownHost: async (host) => host === 'mail.example.com' },
      { cwd: tmp2, now: () => Date.now() },
    )
    await svc.start()
    svc.oauth?.registerResource({
      path: '/mcp',
      name: 'Haraka MCP',
      scopes: { 'mail:read': 'Read mail' },
      defaultScopes: ['mail:read'],
    })
  })
  after(async () => {
    await svc.close()
    fs.rmSync(tmp2, { recursive: true, force: true })
  })

  it('says the host on one of the server’s names, the resource’s name on any other', async () => {
    const registered = await send(
      new Request(`${BASE}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Test Client',
          redirect_uris: [REDIRECT],
          application_type: 'native',
        }),
      }),
    )
    assert.equal(registered.status, 201)
    const clientId = ((await registered.json()) as { client_id: string }).client_id
    const signIn = await (await authorize(BASE, clientId, { resource: RESOURCE })).text()
    assert.match(signIn, /<h1>Sign in to mail\.example\.com mail<\/h1>/)
    assert.match(signIn, /to authorize <b>Test Client<\/b>/)
    // a Host the server does not serve never names the page
    const forged = await (await authorize(OTHER, clientId)).text()
    assert.match(forged, /<h1>Sign in to Haraka MCP<\/h1>/)
    assert.doesNotMatch(forged, /other\.example\.com mail/)

    const signedIn = await send(
      new Request(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ username: 'root@example.com', password: 'operator-password' }),
      }),
    )
    const cookie = (signedIn.headers.get('set-cookie') ?? '').split(';')[0] as string
    assert.ok(cookie)
    const consent = await (
      await send(new Request(authorizeUrlFor(BASE, clientId, { resource: RESOURCE }), { headers: { cookie } }))
    ).text()
    assert.match(consent, /<h1>Test Client wants to use mail\.example\.com mail<\/h1>/)
    const elsewhere = await (await send(new Request(authorizeUrlFor(OTHER, clientId), { headers: { cookie } }))).text()
    assert.match(elsewhere, /<h1>Test Client wants to use Haraka MCP<\/h1>/)
  })
})

describe('OAuth client ID metadata document fetches', () => {
  it('are budgeted per client address', async () => {
    const { log } = testLog()
    const dir = fs.mkdtempSync(path.join(tmp, 'cimd-budget-'))
    const config = createConfigLoader(
      { kind: 'objects', objects: { auth: { main: { scrypt_cost: 10, scram_iterations: 4096 } } }, env: false },
      log,
    )
    let now = Date.parse('2026-11-30T12:00:00Z')
    let fetches = 0
    const svc = await createAuthService(
      { config, log, services: new ServiceRegistry() },
      {
        cwd: dir,
        now: () => now,
        fetch: async () => {
          fetches++
          return new Response('no', { status: 404 })
        },
      },
    )
    try {
      const oauth = svc.oauth
      assert.ok(oauth)
      let n = 0
      const authorize = (ip: string) =>
        oauth.handle(
          new Request(`${BASE}/oauth/authorize?client_id=${encodeURIComponent(`https://c${n++}.example/x.json`)}`),
          undefined,
          { ip, secure: true },
        )
      for (let i = 0; i < 25; i++) assert.equal((await authorize('198.51.100.1')).status, 400)
      assert.equal(fetches, 10)
      await authorize('198.51.100.2')
      assert.equal(fetches, 11)
      now += 61_000
      await authorize('198.51.100.1')
      assert.equal(fetches, 12)
    } finally {
      await svc.close()
    }
  })
})
