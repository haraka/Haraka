import { base32Decode, hotp, totpStep } from '#auth'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, type Page, request, test as base } from '@playwright/test'
import { suiteLogin } from '../../webmail/phone.ts'

export const suiteUrl = () => process.env.WEBMAIL_SUITE_URL as string
export const fakeUrl = () => process.env.WEBMAIL_E2E_URL as string

export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
export const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }

export interface User {
  readonly username: string
  readonly password: string
}

export interface Watch {
  /** Problems the page showed, as text lines: page errors, console errors, failed requests, HTTP status 400 and up. */
  readonly problems: string[]
  /** Problems matching `pattern` are expected from here on (a test that provokes a failure on purpose). */
  allow(pattern: RegExp): void
}

/**
 * Every test watches its page: an uncaught error, a console error, a failed request or an HTTP error status fails the
 * test, except the sign-in probe (`/auth/session` 401) and what the test allows.
 */
export const test = base.extend<{ watch: Watch }>({
  watch: [
    async ({ page }, use) => {
      const problems: string[] = []
      const allowed: RegExp[] = [/\/auth\/session .*401/]
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
      page.on('console', (m) => {
        // the status of a failed fetch is logged by the response listener below, with its URL
        if (m.type() === 'error' && !m.text().startsWith('Failed to load resource'))
          problems.push(`console: ${m.text()}`)
      })
      page.on('requestfailed', (r) => {
        const why = r.failure()?.errorText ?? ''
        // WebKit's sign-in helper (suiteLogin) aborts the endless push stream on purpose
        if (!why.includes('ERR_ABORTED') && !why.includes('Blocked by Web Inspector'))
          problems.push(`requestfailed: ${r.method()} ${r.url()} ${why}`)
      })
      page.on('response', (r) => {
        if (r.status() >= 400) problems.push(`response: ${r.request().method()} ${r.url()} ${r.status()}`)
      })
      await use({ problems, allow: (p) => allowed.push(p) })
      const unexpected = problems.filter((p) => !allowed.some((a) => a.test(p)))
      expect(unexpected, 'console errors and failed requests').toEqual([])
    },
    { auto: true },
  ],
})

export { expect }

/** A fresh account (no admin role) made through the operator API, so a test owns its password and its state. */
export async function newUser(prefix: string, base = suiteUrl()): Promise<User> {
  const api = await request.newContext({ baseURL: base })
  try {
    const login = await api.post('/auth/login', { data: OPERATOR })
    const { csrfToken } = (await login.json()) as { csrfToken: string }
    // the session cookie is Secure, which the request context does not send to http://127.0.0.1
    const cookie = (login.headers()['set-cookie'] ?? '').split(';')[0] as string
    const username = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}@suite.test`
    const password = 'plain-user-password-1'
    const res = await api.post('/api/v1/directory/principals', {
      headers: { cookie, 'x-csrf-token': csrfToken },
      data: { name: username, emails: [username], password },
    })
    expect(res.status(), await res.text()).toBe(201)
    return { username, password }
  } finally {
    await api.dispose()
  }
}

/** Signs in to the webmail of the suite through the form and lands on `hash`. */
export async function signIn(page: Page, user: User, hash = ''): Promise<void> {
  await suiteLogin(page, test.info().project.use.defaultBrowserType ?? 'chromium', user, hash)
}

/** The tabs of Settings, in the order the screen shows them (S/MIME only where the server enables it). */
export const TAB_NAMES = [
  'Identities & signatures',
  'Masked addresses',
  'Booking pages',
  'Vacation response',
  'Appearance',
  'Remote images',
  'Notifications',
  'Connected apps',
  'Sign out everywhere',
  'Delegation',
  'Filters',
  'S/MIME',
  'Keyboard shortcuts',
] as const

export interface Connected {
  readonly clientId: string
  readonly accessToken: string
  readonly refreshToken: string | undefined
}

/**
 * Connects an OAuth client to `user`'s account as an MCP app would (registration, the consent page with the web
 * session, PKCE exchange) and keeps the tokens. `clientId` consents again as an app already registered.
 * A copy of test/webmail/support/oauth-app.ts, which discards the tokens.
 */
export async function connectApp(
  user: User,
  clientName: string,
  scopes: readonly string[],
  opts: { history?: string; clientId?: string } = {},
): Promise<Connected> {
  const base = suiteUrl()
  const redirect = 'http://127.0.0.1:9/callback'
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(user),
  })
  if (!login.ok) throw new Error(`login ${login.status}`)
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  let clientId = opts.clientId
  if (clientId === undefined) {
    const reg = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [redirect], application_type: 'native' }),
    })
    if (reg.status !== 201) throw new Error(`register ${reg.status}: ${await reg.text()}`)
    clientId = ((await reg.json()) as { client_id: string }).client_id
  }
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
  const consent = new URLSearchParams({
    pending: field('pending'),
    csrf: field('csrf'),
    decision: 'allow',
    history: opts.history ?? '90',
  })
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
  const t = (await token.json()) as { access_token: string; refresh_token?: string }
  return { clientId, accessToken: t.access_token, refreshToken: t.refresh_token }
}

/** The user's grants as the server lists them, signed in with a fresh session. */
export async function grantsOf(
  user: User,
): Promise<{ id: string; client: string; scopes: string[]; historyDays?: number }[]> {
  const base = suiteUrl()
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(user),
  })
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  const res = await fetch(`${base}/api/v1/me/oauth/grants`, { headers: { cookie, accept: 'application/json' } })
  return ((await res.json()) as { grants: { id: string; client: string; scopes: string[]; historyDays?: number }[] })
    .grants
}

export interface WebSession {
  readonly cookie: string
  readonly csrf: string
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>
}

/** A signed-in cookie session as a script holds it: the cookie by hand (it is Secure) and the CSRF token. */
export async function webSession(user: User, base = suiteUrl(), remember = false): Promise<WebSession> {
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ ...user, remember }),
  })
  if (!login.ok) throw new Error(`login ${login.status}: ${await login.text()}`)
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  const { csrfToken: csrf } = (await login.json()) as { csrfToken: string }
  return {
    cookie,
    csrf,
    call: (method, path, body, headers = {}) =>
      fetch(`${base}${path}`, {
        method,
        headers: { cookie, 'x-csrf-token': csrf, origin: base, 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
  }
}

/** Whether the cookie still has a live session. */
export async function sessionAlive(cookie: string, base = suiteUrl()): Promise<boolean> {
  return (await fetch(`${base}/auth/session`, { headers: { cookie } })).status === 200
}

/** The code an authenticator shows `offset` steps from now; the server refuses a step it has used. */
export const totpNow = (secret: string, offset: number) =>
  hotp(base32Decode(secret) as Uint8Array, totpStep(Date.now()) + offset)

/** Turns two-step sign-in on for `user` through the API; returns the secret. */
export async function enrolTotp(user: User): Promise<string> {
  const session = await webSession(user)
  const setup = await session.call('POST', '/auth/totp/setup', {})
  const { secret } = (await setup.json()) as { secret: string }
  const confirm = await session.call('POST', '/auth/totp/confirm', { code: totpNow(secret, 0) })
  if (confirm.status !== 204) throw new Error(`totp confirm ${confirm.status}`)
  return secret
}

/** The status of a JMAP session request with HTTP Basic, as a mail app signed in with this password would get. */
export async function mailAppStatus(user: User, password: string, base = suiteUrl()): Promise<number> {
  const basic = Buffer.from(`${user.username}:${password}`).toString('base64')
  return (await fetch(`${base}/.well-known/jmap`, { headers: { authorization: `Basic ${basic}` } })).status
}

const suiteServer = '../../../test/webmail/support/suite-server.ts'

/** A suite of its own, for a test that changes configuration or can ban the loopback address for everyone. */
export interface OwnServer {
  readonly base: string
  stop(): Promise<void>
}

export async function startOwn(files: Record<string, string> = {}): Promise<OwnServer> {
  const { startSuiteServer } = (await import(suiteServer)) as {
    startSuiteServer: (files: Record<string, string>) => Promise<{ base: string; stop(): Promise<void> }>
  }
  return startSuiteServer(files)
}

/**
 * `examples/suite`'s auth.ini with more settings: a file `startSuiteServer` replaces whole must keep the directory and
 * bootstrap sections, whose data path goes to `dataDir` (a directory the caller makes and removes).
 */
export async function authIni(extra: string, dataDir: string): Promise<string> {
  const original = await readFile(new URL('../../../../../../examples/suite/config/auth.ini', import.meta.url), 'utf8')
  return `${original.replace('../../.work/suite/', `${dataDir}/`)}\n[main]\nscrypt_cost=10\n${extra}\n`
}

/** An app password made through the API; returns its secret. */
export async function createAppPassword(user: User, label: string, scopes: string[] = []): Promise<string> {
  const session = await webSession(user)
  const res = await session.call('POST', '/api/v1/me/app-passwords', { label, scopes })
  if (res.status !== 201 && res.status !== 200) throw new Error(`app password ${res.status}: ${await res.text()}`)
  return ((await res.json()) as { secret: string }).secret
}

/**
 * Saves a screenshot as bug evidence when `W9_EVIDENCE` names a directory (the audit run sets it); otherwise a no-op,
 * so ordinary runs write nothing outside the test output.
 */
export async function evidence(page: Page, id: string): Promise<void> {
  const dir = process.env.W9_EVIDENCE
  if (dir) await page.screenshot({ path: `${dir}/${id}.png`, fullPage: true })
}

const basicAuth = (u: User) => `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

/** JMAP calls as a user (HTTP Basic), for set-up and checks outside the browser. */
export async function jmap(u: User, calls: unknown[]): Promise<Record<string, unknown>[]> {
  const res = await fetch(`${suiteUrl()}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basicAuth(u), 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:principals'],
      methodCalls: calls,
    }),
  })
  return ((await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }).methodResponses.map(
    (r) => r[1] as Record<string, unknown>,
  )
}

export async function mailAccountOf(u: User): Promise<string> {
  const session = (await (
    await fetch(`${suiteUrl()}/.well-known/jmap`, { headers: { authorization: basicAuth(u) } })
  ).json()) as {
    primaryAccounts: Record<string, string>
  }
  return session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
}

/** `owner` shares a new mailbox read-only with `sharee`, so the owner's account shows in the sharee's session. Returns the owner's account id. */
export async function shareMailbox(owner: User, sharee: User): Promise<string> {
  const ownerAccount = await mailAccountOf(owner)
  const shareeAccount = await mailAccountOf(sharee)
  const [people] = await jmap(sharee, [['Principal/get', { accountId: shareeAccount, ids: null }, 'p']])
  const principal = ((people?.list ?? []) as { id: string; email: string | null }[]).find(
    (p) => p.email === sharee.username,
  )
  if (!principal) throw new Error('sharee has no principal')
  const [made] = await jmap(owner, [['Mailbox/set', { accountId: ownerAccount, create: { m: { name: 'Team' } } }, 'm']])
  const id = (made?.created as { m: { id: string } } | undefined)?.m.id
  if (!id) throw new Error('no mailbox made')
  const [done] = await jmap(owner, [
    [
      'Mailbox/set',
      { accountId: ownerAccount, update: { [id]: { [`shareWith/${principal.id}`]: { mayReadItems: true } } } },
      'u',
    ],
  ])
  if (!done?.updated) throw new Error(`share failed: ${JSON.stringify(done)}`)
  return ownerAccount
}
