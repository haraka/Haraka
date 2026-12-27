import { createHash, randomBytes } from 'node:crypto'
import { expect, type Page } from '@playwright/test'
import { type Credentials, signInCookie } from './http.ts'
import { OAUTH_CALLBACK, world } from './world.ts'

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export interface Authorize {
  readonly url: string
  readonly verifier: string
}

/** An authorization request of the run's registered client; a `null` in `over` drops that parameter. */
export function authorize(
  over: Record<string, string | null> = {},
  client: 'client' | 'clientWithUri' = 'client',
): Authorize {
  const w = world()
  const { verifier, challenge } = pkce()
  const params: Record<string, string | null> = {
    response_type: 'code',
    client_id: w[client],
    redirect_uri: OAUTH_CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: `${w.base}/mcp`,
    scope: 'mail:read mail:send admin',
    state: 'state-1',
    ...over,
  }
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== null) q.set(k, v)
  return { url: `/oauth/authorize?${q}`, verifier }
}

/**
 * What the browser did at the application's redirect. WebKit keeps no Secure cookie from plain http, so there the
 * session cookie is carried by hand and a redirect (which a route cannot pass on) is collected instead of followed;
 * Chromium sees the request itself.
 */
export async function callbackOf(page: Page, browserName: string): Promise<() => Promise<URL>> {
  if (browserName !== 'webkit') {
    await page.route(`${OAUTH_CALLBACK}**`, (route) => route.fulfill({ status: 200, body: 'the application' }))
    const arrived: string[] = []
    page.on('request', (r) => {
      if (r.url().startsWith(OAUTH_CALLBACK)) arrived.push(r.url())
    })
    return async () => {
      await expect.poll(() => arrived.length).toBeGreaterThan(0)
      return new URL(arrived[0] as string)
    }
  }
  const redirects: string[] = []
  const origin = new URL(world().base).origin
  let session = ''
  await page.route('**/*', async (route) => {
    if (new URL(route.request().url()).origin !== origin) return route.fallback()
    const response = await route.fetch({ headers: { ...route.request().headers(), cookie: session }, maxRedirects: 0 })
    session ||= response.headers()['set-cookie']?.split(';')[0] ?? ''
    if (response.status() !== 303) return route.fulfill({ response })
    redirects.push(response.headers().location ?? '')
    return route.fulfill({ status: 200, body: 'redirected' })
  })
  return async () => {
    await expect.poll(() => redirects.length).toBeGreaterThan(0)
    return new URL(redirects[0] as string)
  }
}

export async function signIn(page: Page, user: Credentials): Promise<void> {
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

/** Sign-in and consent in the browser: leaves the page on the consent screen. */
export async function toConsent(page: Page, url: string, user: Credentials): Promise<void> {
  await page.goto(url)
  await signIn(page, user)
  await expect(page.locator('form[action="/oauth/authorize"]')).toBeVisible()
}

export interface Pending {
  readonly pending: string
  readonly csrf: string
}

/** The consent form of a signed-in user, fetched without a browser: its hidden fields. */
export async function consentFields(base: string, auth: { cookie: string }, url: string): Promise<Pending> {
  const html = await (await fetch(`${base}${url}`, { headers: { cookie: auth.cookie } })).text()
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] ?? ''
  return { pending: field('pending'), csrf: field('csrf') }
}

export async function allow(
  base: string,
  auth: { cookie: string },
  fields: Pending,
  extra: Record<string, string | string[]> = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  const body = new URLSearchParams({ pending: fields.pending, csrf: fields.csrf, decision: 'allow', history: '90' })
  for (const [k, v] of Object.entries(extra)) {
    body.delete(k)
    for (const one of Array.isArray(v) ? v : [v]) body.append(k, one)
  }
  return fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: auth.cookie, origin: base, ...headers },
    body: body.toString(),
  })
}

export async function grantsOf(
  base: string,
  user: Credentials,
): Promise<{ client: string; scopes: string[]; historyDays?: number }[]> {
  const { cookie } = await signInCookie(base, user)
  const res = await fetch(`${base}/api/v1/me/oauth/grants`, { headers: { cookie } })
  return ((await res.json()) as { grants: { client: string; scopes: string[]; historyDays?: number }[] }).grants
}
