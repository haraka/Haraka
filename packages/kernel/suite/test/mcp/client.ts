import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

/** An MCP client's OAuth state, with the browser step done by `authorize`. */
export class Provider implements OAuthClientProvider {
  info: unknown
  saved: { access_token: string } | undefined
  verifier = ''
  authUrl: URL | null = null
  readonly redirectUrl = 'http://127.0.0.1:33418/callback'
  get clientMetadata() {
    return {
      client_name: 'SDK test client',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }
  }
  clientInformation() {
    return this.info as never
  }
  saveClientInformation(info: unknown) {
    this.info = info
  }
  tokens() {
    return this.saved as never
  }
  saveTokens(tokens: { access_token: string }) {
    this.saved = tokens
  }
  redirectToAuthorization(url: URL) {
    this.authUrl = url
  }
  saveCodeVerifier(v: string) {
    this.verifier = v
  }
  codeVerifier() {
    return this.verifier
  }
}

export async function login(base: string, username: string, password: string): Promise<string> {
  const r = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(r.status, 200)
  return (r.headers.get('set-cookie') ?? '').split(';')[0] as string
}

/** The user's part: open the authorization URL signed in, tick `scopes`, allow; returns the code. */
export async function authorize(
  base: string,
  url: URL,
  cookie: string,
  scopes: string[],
  history = '90',
): Promise<string> {
  const page = await (await fetch(url, { headers: { cookie } })).text()
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(page)?.[1] as string
  assert.ok(field('pending'), page)
  const body = new URLSearchParams({ pending: field('pending'), csrf: field('csrf'), decision: 'allow', history })
  for (const s of scopes) body.append('scope', s)
  const r = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    headers: { cookie, origin: base, 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'manual',
  })
  const location = new URL(r.headers.get('location') as string)
  assert.equal(location.searchParams.get('iss'), base)
  return location.searchParams.get('code') as string
}

/**
 * Connects the SDK client, running the OAuth flow on the first 401. `request` replaces the scopes the client asks
 * for (the SDK asks for the challenge's default scopes; mail:send needs asking).
 */
export async function connect(
  base: string,
  provider: Provider,
  cookie: string,
  scopes: string[],
  request?: string[],
  history?: string,
): Promise<Client> {
  const url = new URL(`${base}/mcp`)
  const client = new Client({ name: 'sdk-test', version: '1.0.0' })
  const first = new StreamableHTTPClientTransport(url, { authProvider: provider })
  await assert.rejects(client.connect(first), /Unauthorized/)
  assert.ok(provider.authUrl)
  if (request) provider.authUrl.searchParams.set('scope', request.join(' '))
  await first.finishAuth(await authorize(base, provider.authUrl, cookie, scopes, history))
  const connected = new Client({ name: 'sdk-test', version: '1.0.0' })
  await connected.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }))
  return connected
}
