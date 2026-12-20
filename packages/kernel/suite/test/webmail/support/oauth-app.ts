import { createHash, randomBytes } from 'node:crypto'

/**
 * Connects an OAuth client (as an MCP app would) to `user`'s account on a real server with haraka-suite/auth and
 * haraka-suite/mcp: dynamic registration, the consent page with the user's web session, PKCE code exchange. The grant
 * then shows in `/api/v1/me/oauth/grants`.
 */
export async function connectApp(
  base: string,
  user: { readonly username: string; readonly password: string },
  clientName: string,
  scopes: readonly string[],
  history = '90',
): Promise<void> {
  const redirect = 'http://127.0.0.1:9/callback'
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(user),
  })
  if (!login.ok) throw new Error(`login ${login.status}`)
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  const reg = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirect], application_type: 'native' }),
  })
  if (reg.status !== 201) throw new Error(`register ${reg.status}: ${await reg.text()}`)
  const clientId = ((await reg.json()) as { client_id: string }).client_id
  const verifier = randomBytes(32).toString('base64url')
  const resource = `${base}/mcp`
  const page = await fetch(
    `${base}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 's',
      resource,
      scope: scopes.join(' '),
    })}`,
    { headers: { cookie } },
  )
  const html = await page.text()
  if (page.status !== 200) throw new Error(`authorize ${page.status}: ${html.slice(0, 300)}`)
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] ?? ''
  const consent = new URLSearchParams({ pending: field('pending'), csrf: field('csrf'), decision: 'allow', history })
  for (const s of scopes) consent.append('scope', s)
  const allow = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: base },
    body: consent.toString(),
  })
  const code = new URL(allow.headers.get('location') ?? `${base}/`).searchParams.get('code')
  if (allow.status !== 303 || !code) throw new Error(`consent ${allow.status}: ${await allow.text()}`)
  const token = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirect,
      resource,
    }).toString(),
  })
  if (!token.ok) throw new Error(`token ${token.status}: ${await token.text()}`)
}
