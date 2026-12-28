import { createHash } from 'node:crypto'
import type { Page } from '@playwright/test'
import { fitProblems, measureFit, sweepWidths, expectFits } from '../../support/fit.ts'
import { assertWcagContrast } from '../../webmail/support.ts'
import { reachMailDomain } from '../../webmail/suite/mail-domain.ts'
import { test, expect } from './fixtures.ts'
import { newUser, signInCookie } from './http.ts'
import { allow, authorize, callbackOf, consentFields, grantsOf, pkce, signIn, toConsent } from './oauth.ts'
import { OAUTH_CALLBACK, world } from './world.ts'

test.use({ serviceWorkers: 'block' })

const h1 = (page: Page) => page.getByRole('heading', { level: 1 })
const refused = async (page: Page, url: string, status: number, message: string) => {
  const res = await page.goto(url)
  expect(res?.status()).toBe(status)
  await expect(h1(page)).toHaveText('Cannot authorize this application')
  await expect(page.locator('.err')).toHaveText(message)
  expect(new URL(page.url()).pathname, 'an error is a page, never a redirect').toBe('/oauth/authorize')
}
const fresh = () => newUser(world().base, 'oa')

test('WM-PUB-001: an unknown client, or a redirect URI that is not registered, gets a 400 page and no redirect', async ({
  page,
}) => {
  await refused(page, authorize({ client_id: 'hkc_nobody' }).url, 400, 'Unknown client.')
  await refused(
    page,
    authorize({ redirect_uri: 'https://evil.example/callback' }).url,
    400,
    'The redirect URI is not registered for this client.',
  )
  await refused(
    page,
    authorize({ redirect_uri: 'http://127.0.0.1:33418/elsewhere' }).url,
    400,
    'The redirect URI is not registered for this client.',
  )
  // RFC 8252 §7.3: a loopback redirect may use another port
  await page.goto(authorize({ redirect_uri: 'http://127.0.0.1:41999/callback' }).url)
  await expect(page.getByLabel('Password')).toBeVisible()
})

test('WM-PUB-002: response_type other than code is refused with its code', async ({ page }) => {
  await refused(
    page,
    authorize({ response_type: 'token' }).url,
    400,
    'response_type must be code (unsupported_response_type)',
  )
})

test('WM-PUB-003: PKCE is required and only S256 is accepted', async ({ page }) => {
  const pkceError = 'PKCE with code_challenge_method=S256 is required (invalid_request)'
  await refused(page, authorize({ code_challenge: null, code_challenge_method: null }).url, 400, pkceError)
  await refused(page, authorize({ code_challenge_method: 'plain' }).url, 400, pkceError)
  await refused(page, authorize({ code_challenge: 'too-short' }).url, 400, pkceError)
})

test('WM-PUB-004: an unknown resource and an unknown scope are refused', async ({ page }) => {
  await refused(
    page,
    authorize({ resource: 'https://other.example/mcp' }).url,
    400,
    'unknown resource (invalid_target)',
  )
  await refused(
    page,
    authorize({ resource: `${world().base}/nothing-here` }).url,
    400,
    'unknown resource (invalid_target)',
  )
  await page.goto(authorize({ scope: 'mail:read bogus' }).url)
  await expect(page.locator('.err')).toHaveText(/^unknown scope; supported: mail:read .*admin \(invalid_scope\)$/)
  await expect(page.locator('.err')).toContainText('calendar:read')
})

test('WM-PUB-005: a plain user who asks only for admin is told no scope is available', async ({ page }) => {
  const user = await fresh()
  await page.goto(authorize({ scope: 'admin' }).url)
  await signIn(page, user)
  await expect(page.locator('.err')).toHaveText(
    'none of the requested scopes is available to this user (invalid_scope)',
  )
  await expect(h1(page)).toHaveText('Cannot authorize this application')
})

test('WM-PUB-006: the sign-in page names the application and offers a password or a passkey @phone', async ({
  page,
  browserName,
}, info) => {
  await callbackOf(page, browserName)
  await page.goto(authorize().url)
  await expect(page).toHaveTitle('Sign in')
  await expect(h1(page)).toHaveText('Sign in to Haraka MCP')
  await expect(page.locator('main p').first()).toHaveText('to authorize Assistant.')
  await expect(page.locator('main p b')).toHaveText('Assistant')
  await expect(page.getByLabel('Email address')).toBeVisible()
  await expect(page.getByLabel('Password')).toHaveAttribute('type', 'password')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible()
  await expect(page.getByText(/keep me signed in|stay signed in/i)).toHaveCount(0)
  await expect(page.getByLabel('Code')).toBeHidden()
  const fit = await measureFit(page, 'button, input', 'main')
  expect(fitProblems(fit), info.project.name).toEqual([])
  const button = await page.getByRole('button', { name: 'Sign in' }).boundingBox()
  expect(button?.height, 'a tap target').toBeGreaterThanOrEqual(36)
})

test('WM-PUB-006: on the server’s own host name the page names the host', async ({ page, context }) => {
  await reachMailDomain(context)
  const origin = `http://suite.test:${new URL(world().base).port}`
  await page.goto(`${origin}${authorize({ resource: `${origin}/mcp` }).url}`)
  await expect(h1(page)).toHaveText('Sign in to suite.test mail')
})

test('WM-PUB-007: a wrong password is answered in the page, without a reload', async ({ page, expected }) => {
  expected.push(/response: 401 POST .*\/auth\/login/)
  await page.goto(authorize().url)
  await page.evaluate(() => {
    ;(window as unknown as { marker: number }).marker = 1
  })
  await page.getByLabel('Email address').fill('nobody@suite.test')
  await page.getByLabel('Password').fill('not the password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  const alert = page.getByRole('alert')
  await expect(alert).toHaveText(
    'Wrong username or password. Check your password. After many failed attempts, sign-in is paused for a few minutes.',
  )
  expect(
    await page.evaluate(() => (window as unknown as { marker?: number }).marker),
    'the page was not reloaded',
  ).toBe(1)
  await expect(page.getByLabel('Password')).toBeVisible()
})

test('WM-PUB-009: a correct sign-in reloads into the consent page', async ({ page }) => {
  const user = await fresh()
  await page.goto(authorize().url)
  await page.evaluate(() => {
    ;(window as unknown as { marker: number }).marker = 1
  })
  await signIn(page, user)
  await expect(page).toHaveTitle('Authorize')
  expect(
    await page.evaluate(() => (window as unknown as { marker?: number }).marker),
    'the page was reloaded',
  ).toBeUndefined()
  expect(new URL(page.url()).pathname).toBe('/oauth/authorize')
})

test('WM-PUB-010: the consent page says who, what and where, and starts sensitive access unticked @phone', async ({
  page,
  browserName,
}, info) => {
  const user = await fresh()
  await callbackOf(page, browserName)
  await toConsent(page, authorize().url, user)
  await expect(h1(page)).toHaveText('Assistant wants to use Haraka MCP')
  await expect(page.locator('main form').locator('xpath=preceding-sibling::p[1]')).toHaveText(
    `Signed in as ${user.username}. After you allow it, the application acts as you with the access ticked below. It returns to 127.0.0.1:33418.`,
  )
  await expect(page.locator('main p b').first()).toHaveText(user.username)
  const read = page.getByRole('checkbox', { name: /Read and search your mail/ })
  const send = page.getByRole('checkbox', { name: /Send mail as you/ })
  await expect(read).toBeChecked()
  await expect(send).not.toBeChecked()
  await expect(page.locator('li', { hasText: 'Read and search your mail' }).locator('small')).toHaveText('(mail:read)')
  await expect(page.locator('li', { hasText: 'Send mail as you' })).toContainText(
    '(mail:send) — off unless you tick it',
  )
  await expect(page.locator('li', { hasText: 'Read and search your mail' })).not.toContainText('off unless you tick it')
  await expect(page.getByText('Not available to you: admin')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: /Operate the server/ })).toHaveCount(0)
  await expect(page.getByText('You can disconnect it at any time in your settings.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Deny' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Allow' })).toBeVisible()
  const fit = await measureFit(page, 'button, input, select', 'main')
  expect(fitProblems(fit), info.project.name).toEqual([])
  for (const name of ['Deny', 'Allow']) {
    const box = await page.getByRole('button', { name }).boundingBox()
    expect(box?.height, `${name} is a tap target`).toBeGreaterThanOrEqual(36)
  }
})

test('WM-PUB-011: the history choice offers five windows, 90 days first chosen, with its hint', async ({ page }) => {
  const user = await fresh()
  await toConsent(page, authorize().url, user)
  const history = page.getByLabel('How much history can it see?')
  await expect(history.locator('option')).toHaveText([
    'Last 7 days',
    'Last 30 days',
    'Last 90 days',
    'Last year',
    'Everything',
  ])
  await expect(history).toHaveValue('90')
  await expect(
    page.getByText('Mail by date received, files by date added or changed, events by end date.'),
  ).toBeVisible()
  await history.selectOption({ label: 'Last year' })
  await expect(history).toHaveValue('365')
})

test('WM-PUB-012: a client’s own page address shows under the redirect line', async ({ page }) => {
  const user = await fresh()
  await toConsent(page, authorize({}, 'clientWithUri').url, user)
  await expect(h1(page)).toHaveText('Assistant with a page wants to use Haraka MCP')
  await expect(page.locator('main p').first().locator('small')).toHaveText(world().clientUri)
  await page.goto(authorize().url)
  await expect(page.locator('main p').first().locator('small')).toHaveCount(0)
})

test('WM-PUB-013: Allow sends the browser to the application with a code, and the grant lists what was ticked', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName === 'webkit',
    'the grant is read through the webmail, which WebKit cannot sign in to over plain http',
  )
  const w = world()
  const user = await fresh()
  const reached = await callbackOf(page, browserName)
  const asked = authorize({ state: 'abc 123', scope: 'mail:read mail:send calendar:read' })
  await toConsent(page, asked.url, user)
  await page.getByRole('checkbox', { name: /Send mail as you/ }).check()
  await page.getByLabel('How much history can it see?').selectOption({ label: 'Last 7 days' })
  await page.getByRole('button', { name: 'Allow' }).click()
  const back = await reached()
  expect(back.origin + back.pathname).toBe(OAUTH_CALLBACK)
  expect(back.searchParams.get('state')).toBe('abc 123')
  expect(back.searchParams.get('iss')).toBe(w.base)
  const code = back.searchParams.get('code') as string
  expect(code).toMatch(/^hkx_/)
  const token = await fetch(`${w.base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: asked.verifier,
      client_id: w.client,
      redirect_uri: OAUTH_CALLBACK,
      resource: `${w.base}/mcp`,
    }),
  })
  expect(token.status).toBe(200)
  expect(await token.json()).toMatchObject({ token_type: 'Bearer' })
  const [grant] = await grantsOf(w.base, user)
  expect(grant).toMatchObject({ client: 'Assistant', historyDays: 7 })
  expect(grant?.scopes.toSorted()).toEqual(['calendar:read', 'mail:read', 'mail:send'])

  await page.goto('/webmail/#/settings')
  await page.getByRole('button', { name: 'Connected apps' }).click()
  const app = page.getByRole('listitem', { name: 'Assistant', exact: true })
  await expect(app.getByRole('list', { name: 'Access' })).toHaveText(/Read mail\s*Send mail\s*Read calendars/)
  await expect(app).toContainText('Limited to the last 7 days of mail.')
})

test('WM-PUB-014: Deny sends the browser back with access_denied and the state', async ({ page, browserName }) => {
  const user = await fresh()
  const reached = await callbackOf(page, browserName)
  await toConsent(page, authorize({ state: 'keep-me' }).url, user)
  await page.getByRole('button', { name: 'Deny' }).click()
  const back = await reached()
  expect(back.origin + back.pathname).toBe(OAUTH_CALLBACK)
  expect(Object.fromEntries(back.searchParams)).toMatchObject({
    error: 'access_denied',
    error_description: 'the user denied access',
    state: 'keep-me',
  })
  expect(back.searchParams.has('code')).toBe(false)
  expect(await grantsOf(world().base, user)).toEqual([])
})

test('WM-PUB-015: Allow with every box unticked is a refusal', async ({ page, browserName }) => {
  const user = await fresh()
  const reached = await callbackOf(page, browserName)
  await toConsent(page, authorize().url, user)
  await page.getByRole('checkbox', { name: /Read and search your mail/ }).uncheck()
  await page.getByRole('button', { name: 'Allow' }).click()
  const back = await reached()
  expect(Object.fromEntries(back.searchParams)).toMatchObject({
    error: 'access_denied',
    error_description: 'no scope was granted',
    state: 'state-1',
  })
  expect(back.searchParams.has('code')).toBe(false)
  expect(await grantsOf(world().base, user)).toEqual([])
})

test('WM-PUB-016: unticking a scope leaves it out of the grant', async ({ page, browserName }) => {
  const w = world()
  const user = await fresh()
  const reached = await callbackOf(page, browserName)
  const asked = authorize({ scope: 'mail:read calendar:read contacts:read' })
  await toConsent(page, asked.url, user)
  await page.getByRole('checkbox', { name: /Read your calendars/ }).uncheck()
  await page.getByRole('button', { name: 'Allow' }).click()
  const code = (await reached()).searchParams.get('code') as string
  const token = await fetch(`${w.base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: asked.verifier,
      client_id: w.client,
      redirect_uri: OAUTH_CALLBACK,
    }),
  })
  expect(token.status).toBe(200)
  expect(((await token.json()) as { scope?: string }).scope?.split(' ').toSorted()).toEqual([
    'contacts:read',
    'mail:read',
  ])
  const [grant] = await grantsOf(w.base, user)
  expect(grant?.scopes.toSorted()).toEqual(['contacts:read', 'mail:read'])
})

test('WM-PUB-017: a consent form that is stale, forged or another person’s is refused with its reason', async () => {
  const w = world()
  const user = await fresh()
  const stranger = await fresh()
  const mine = await signInCookie(w.base, user)
  const theirs = await signInCookie(w.base, stranger)
  const asked = () => authorize().url
  const text = async (res: Response) => ((await res.text()).match(/class="err">([^<]*)</) ?? [])[1]

  // no history chosen
  let fields = await consentFields(w.base, mine, asked())
  let res = await allow(w.base, mine, fields, { scope: 'mail:read', history: '' })
  expect([res.status, await text(res)]).toEqual([400, 'Choose how much mail the application may see.'])
  // a pending request that does not exist (or was used)
  res = await allow(w.base, mine, { pending: 'not-a-request', csrf: fields.csrf }, { scope: 'mail:read' })
  expect([res.status, await text(res)]).toEqual([400, 'This request expired; start again from the application.'])
  // used once: the same form again
  fields = await consentFields(w.base, mine, asked())
  expect((await allow(w.base, mine, fields, { scope: 'mail:read' })).status).toBe(303)
  res = await allow(w.base, mine, fields, { scope: 'mail:read' })
  expect([res.status, await text(res)]).toEqual([400, 'This request expired; start again from the application.'])
  // another origin
  fields = await consentFields(w.base, mine, asked())
  res = await allow(w.base, mine, fields, { scope: 'mail:read' }, { origin: 'https://evil.example' })
  expect([res.status, await text(res)]).toEqual([403, 'Cross-origin request refused.'])
  // a CSRF token that is not the session's
  fields = await consentFields(w.base, mine, asked())
  res = await allow(w.base, mine, { ...fields, csrf: 'forged' }, { scope: 'mail:read' })
  expect([res.status, await text(res)]).toEqual([403, 'Your session expired; start again from the application.'])
  // no session at all
  res = await allow(w.base, { cookie: '' }, fields, { scope: 'mail:read' })
  expect([res.status, await text(res)]).toEqual([403, 'Your session expired; start again from the application.'])
  // the page was shown to one person and answered by another
  fields = await consentFields(w.base, mine, asked())
  res = await allow(w.base, theirs, { pending: fields.pending, csrf: theirs.csrf }, { scope: 'mail:read' })
  expect([res.status, await text(res)]).toEqual([
    403,
    'This request belongs to another sign-in; start again from the application.',
  ])
  expect(await grantsOf(w.base, stranger)).toEqual([])
})

test('WM-PUB-018: the page follows ?lang= and Accept-Language, sends its security headers, and fits four widths', async ({
  page,
  request,
}) => {
  const res = await request.get(authorize().url)
  const headers = res.headers()
  const html = await res.text()
  expect(headers['x-frame-options']).toBe('DENY')
  expect(headers['cache-control']).toBe('no-store')
  expect(headers['content-language']).toBe('en')
  expect(headers.vary).toMatch(/Accept-Language/i)
  expect(headers['referrer-policy']).toBe('same-origin')
  const nonce = /style nonce="([^"]+)"/.exec(html)?.[1]
  expect(nonce, 'the style carries a nonce').toBeTruthy()
  expect(html).toContain(`<script nonce="${nonce}">`)
  expect(headers['content-security-policy']).toContain(`style-src 'nonce-${nonce}'`)
  expect(headers['content-security-policy']).toContain(`script-src 'nonce-${nonce}'`)
  expect(headers['content-security-policy']).toContain("default-src 'none'")
  expect(headers['content-security-policy']).toContain("frame-ancestors 'none'")
  const second = await request.get(authorize().url)
  expect(/style nonce="([^"]+)"/.exec(await second.text())?.[1], 'a nonce for each response').not.toBe(nonce)

  const french = await request.get(`${authorize().url}&lang=fr-CA`)
  expect(french.headers()['content-language']).toBe('fr-CA')
  expect(await french.text()).toContain('<html lang="fr-CA">')
  const byHeader = await request.get(authorize().url, { headers: { 'accept-language': 'fr-CA,fr;q=0.8' } })
  expect(await byHeader.text()).toContain('<html lang="fr-CA">')
  const pseudo = await request.get(`${authorize().url}&lang=en-XA`)
  expect(pseudo.headers()['content-language']).toBe('en')
  expect(await pseudo.text()).toContain('<html lang="en-XA">')

  const user = await fresh()
  expectFits(
    await sweepWidths(page, ['sign-in', 'consent'], async (screen) => {
      if (screen === 'sign-in') {
        await page.context().clearCookies()
        await page.goto(authorize().url)
        await expect(page.getByLabel('Password')).toBeVisible()
        return
      }
      await toConsent(page, authorize().url, user)
    }),
  )
})

test.describe('the endpoints that have no page', () => {
  const form = (data: Record<string, string>) => ({
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: new URLSearchParams(data).toString(),
  })

  test('WM-PUB-019: metadata, registration, the code exchange with PKCE, replay, refresh, revocation and CORS', async ({
    request,
  }) => {
    const w = world()
    const meta = await request.get('/.well-known/oauth-authorization-server')
    expect(meta.status()).toBe(200)
    expect(await meta.json()).toMatchObject({
      issuer: w.base,
      authorization_endpoint: `${w.base}/oauth/authorize`,
      token_endpoint: `${w.base}/oauth/token`,
      registration_endpoint: `${w.base}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      response_types_supported: ['code'],
    })
    expect(meta.headers()['access-control-allow-origin']).toBe('*')

    const pre = await request.fetch('/oauth/token', { method: 'OPTIONS' })
    expect(pre.status()).toBe(204)
    expect(pre.headers()['access-control-allow-origin']).toBe('*')
    expect(pre.headers()['access-control-allow-methods']).toContain('POST')

    const bad = await request.post('/oauth/register', { data: { redirect_uris: ['javascript:alert(1)'] } })
    expect(bad.status()).toBe(400)
    expect(await bad.json()).toMatchObject({ error: 'invalid_redirect_uri' })
    const reg = await request.post('/oauth/register', {
      data: { client_name: 'Registered here', redirect_uris: [OAUTH_CALLBACK] },
    })
    expect(reg.status()).toBe(201)
    const client = (await reg.json()) as { client_id: string; token_endpoint_auth_method: string }
    expect(client.client_id).toMatch(/^hkc_/)
    expect(client.token_endpoint_auth_method).toBe('none')

    const user = await fresh()
    const auth = await signInCookie(w.base, user)
    const flow = async () => {
      const { verifier, challenge } = pkce()
      const url = authorize({ client_id: client.client_id, code_challenge: challenge, scope: 'mail:read' }).url
      const fields = await consentFields(w.base, auth, url)
      const res = await allow(w.base, auth, fields, { scope: 'mail:read' })
      expect(res.status).toBe(303)
      return { verifier, code: new URL(res.headers.get('location') as string).searchParams.get('code') as string }
    }
    const exchange = (code: string, verifier: string) =>
      request.post(
        '/oauth/token',
        form({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          client_id: client.client_id,
          redirect_uri: OAUTH_CALLBACK,
        }),
      )

    // a wrong verifier burns the code
    let one = await flow()
    let res = await exchange(one.code, pkce().verifier)
    expect([res.status(), ((await res.json()) as { error: string }).error]).toEqual([400, 'invalid_grant'])
    // the right one
    one = await flow()
    res = await exchange(one.code, one.verifier)
    expect(res.status()).toBe(200)
    const tokens = (await res.json()) as {
      access_token: string
      refresh_token: string
      token_type: string
      scope: string
    }
    expect(tokens).toMatchObject({ token_type: 'Bearer', scope: 'mail:read' })
    const grants = async () => (await grantsOf(w.base, user)).length
    expect(await grants()).toBe(1)

    // replaying the spent code ends the grant (RFC 9700 §4.14.2)
    res = await exchange(one.code, one.verifier)
    expect(res.status()).toBe(400)
    expect(await grants()).toBe(0)

    // a refresh token is used once and rotated
    one = await flow()
    const first = (await (await exchange(one.code, one.verifier)).json()) as { refresh_token: string }
    const refresh = (token: string) =>
      request.post(
        '/oauth/token',
        form({ grant_type: 'refresh_token', refresh_token: token, client_id: client.client_id }),
      )
    res = await refresh(first.refresh_token)
    expect(res.status()).toBe(200)
    const rotated = (await res.json()) as { refresh_token: string }
    expect(rotated.refresh_token).not.toBe(first.refresh_token)
    // revoke ends it
    res = await request.post('/oauth/revoke', form({ token: rotated.refresh_token, client_id: client.client_id }))
    expect(res.status()).toBe(200)
    res = await refresh(rotated.refresh_token)
    expect(res.status()).toBe(400)
    expect(createHash('sha256').update('x').digest('hex')).toBeTruthy()
  })
})

test('WM-PUB-018: the sign-in and consent pages have readable text contrast, light and dark', async ({ page }) => {
  const user = await fresh()
  await page.goto(authorize().url)
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await assertWcagContrast(page, `oauth sign-in ${scheme}`)
  }
  await signIn(page, user)
  await expect(page.locator('form[action="/oauth/authorize"]')).toBeVisible()
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await assertWcagContrast(page, `oauth consent ${scheme}`)
  }
})
