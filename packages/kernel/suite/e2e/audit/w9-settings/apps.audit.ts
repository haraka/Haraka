import { createHash, randomBytes } from 'node:crypto'
import type { Page, Route } from '@playwright/test'
import {
  ALICE,
  connectApp,
  expect,
  fakeUrl,
  grantsOf,
  newUser,
  OPERATOR,
  signIn,
  suiteUrl,
  test,
  type User,
} from './support.ts'

test.use({ serviceWorkers: 'block' })

const GRANTS = '**/api/v1/me/oauth/grants'
const apps = (page: Page) => page.locator('.settings-body')
const card = (page: Page, client: string) => page.getByRole('listitem', { name: client })
const confirmDialog = (page: Page, client: string) => page.getByRole('dialog', { name: `Disconnect ${client}?` })

/** A fresh account with one connected app, signed in on the Connected apps tab. */
async function withApp(page: Page, name = 'Notes Helper', scopes = ['mail:read'], history = '90'): Promise<User> {
  const user = await newUser('apps')
  await connectApp(user, name, scopes, { history })
  await signIn(page, user, '#/settings/apps')
  return user
}

/** Answers the grants list with its real answer after `edit` changed the grants. */
async function editGrants(page: Page, edit: (grants: Record<string, unknown>[]) => void): Promise<void> {
  await page.route(GRANTS, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const real = await route.fetch()
    const json = (await real.json()) as { grants: Record<string, unknown>[] }
    edit(json.grants)
    return route.fulfill({ response: real, json })
  })
}

test('WM-APP-001: Connected apps opens by its tab and by its address, with its heading and intro', async ({ page }) => {
  await signIn(page, ALICE, '#/settings')
  await page.locator('.settings-tabs').getByRole('button', { name: 'Connected apps' }).click()
  await expect(page).toHaveURL(/#\/settings\/apps$/)
  await expect(apps(page).getByRole('heading', { name: 'Connected apps', level: 2 })).toBeVisible()
  const intro = 'Apps you have allowed to use your account, such as AI assistants. Disconnect any you no longer use.'
  await expect(apps(page).getByText(intro, { exact: true })).toBeVisible()
  await page.goto('/webmail/#/settings/apps')
  await page.reload()
  await expect(apps(page).getByText(intro, { exact: true })).toBeVisible()
})

test('WM-APP-002: the list shows Loading… until the answer arrives', async ({ page }) => {
  const user = await newUser('apps')
  await connectApp(user, 'Slow Helper', ['mail:read'])
  await signIn(page, user)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(GRANTS, async (route: Route) => {
    await held
    await route.fallback()
  })
  await page.goto('/webmail/#/settings/apps')
  await expect(apps(page).getByText('Loading…')).toBeVisible()
  await expect(card(page, 'Slow Helper')).toHaveCount(0)
  release()
  await expect(card(page, 'Slow Helper')).toBeVisible()
  await expect(apps(page).getByText('Loading…')).toHaveCount(0)
})

test('WM-APP-003: a grant card shows the name, the scopes in words, the history limit and the dates', async ({
  page,
}) => {
  await signIn(page, ALICE, '#/settings/apps')
  const app = card(page, 'Assistant Desktop')
  await expect(app.getByRole('heading', { name: 'Assistant Desktop', level: 3 })).toBeVisible()
  await expect(app.getByRole('button', { name: 'Disconnect' })).toBeVisible()
  expect(await app.getByRole('list', { name: 'Access' }).getByRole('listitem').allInnerTexts()).toEqual([
    'Read mail',
    'Send mail',
    'Read calendars',
  ])
  await expect(app.getByText('Limited to the last 90 days of mail.', { exact: true })).toBeVisible()
  const today = new Date().toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' })
  await expect(app.getByText(`Connected ${today} · last used today`, { exact: true })).toBeVisible()
})

const ALL_SCOPES = {
  'mail:read': 'Read mail',
  'mail:write': 'Organise mail (move, flag, delete)',
  'mail:send': 'Send mail',
  'calendar:read': 'Read calendars',
  'calendar:write': 'Change calendars',
  'contacts:read': 'Read contacts',
  'contacts:write': 'Change contacts',
  'filters:write': 'Change filters',
  'files:read': 'Read files',
  'files:write': 'Change files',
  admin: 'Administer the server',
}

test('WM-APP-004: every scope shows in plain words, and an unknown scope shows as its raw name', async ({ page }) => {
  // the operator may grant `admin`; this account's list holds only the apps this test makes
  await connectApp(OPERATOR, 'Everything App', Object.keys(ALL_SCOPES))
  await editGrants(page, (grants) => {
    for (const g of grants) if (g.client === 'Everything App') (g.scopes as string[]).push('weird:scope')
  })
  await signIn(page, OPERATOR, '#/settings/apps')
  const words = await card(page, 'Everything App')
    .getByRole('list', { name: 'Access' })
    .getByRole('listitem')
    .allInnerTexts()
  expect([...words].sort()).toEqual([...Object.values(ALL_SCOPES), 'weird:scope'].sort())
  expect(words).toContain('Administer the server')
})

test('WM-APP-005: the history limit line follows the choice made at consent, and no line for Everything', async ({
  page,
}) => {
  const user = await newUser('apps')
  const choices = { '7': 'Seven', '30': 'Thirty', '365': 'Year', all: 'Everything' } as const
  for (const [history, name] of Object.entries(choices)) await connectApp(user, name, ['mail:read'], { history })
  await signIn(page, user, '#/settings/apps')
  await expect(card(page, 'Seven')).toContainText('Limited to the last 7 days of mail.')
  await expect(card(page, 'Thirty')).toContainText('Limited to the last 30 days of mail.')
  await expect(card(page, 'Year')).toContainText('Limited to the last 365 days of mail.')
  await expect(card(page, 'Everything')).not.toContainText('Limited to')
  expect((await grantsOf(user)).find((g) => g.client === 'Everything')?.historyDays).toBeUndefined()
})

test('WM-APP-005: a limit of one day reads in the singular', async ({ page }) => {
  await withApp(page, 'One Day')
  await page.unroute(GRANTS)
  await editGrants(page, (grants) => {
    for (const g of grants) g.historyDays = 1
  })
  await page.reload()
  await expect(card(page, 'One Day')).toContainText('Limited to the last 1 day of mail.')
})

test('WM-APP-006: last used reads yesterday, months and years ago as the clock moves, and unknown for a bad date', async ({
  page,
}) => {
  await withApp(page, 'Aging Helper')
  const text = page.getByText(/last used/)
  await expect(text).toContainText('last used today')
  const now = Date.now()
  const day = 86_400_000
  for (const [days, words] of [
    [1, 'yesterday'],
    [5, '5 days ago'],
    [40, 'last month'],
    [70, '2 months ago'],
    [400, 'last year'],
    [800, '2 years ago'],
  ] as const) {
    await page.clock.setFixedTime(now + days * day + 60_000)
    await page.locator('.settings-tabs').getByRole('button', { name: 'Filters' }).click()
    await page.locator('.settings-tabs').getByRole('button', { name: 'Connected apps' }).click()
    await expect(text).toContainText(`last used ${words}`)
  }
  await editGrants(page, (grants) => {
    for (const g of grants) g.lastUsedAt = 'not a date'
  })
  await page.reload()
  await expect(card(page, 'Aging Helper')).toContainText('last used unknown')
})

test('WM-APP-007: Disconnect asks first, and Cancel keeps the card', async ({ page }) => {
  const user = await withApp(page, 'Keeper')
  await card(page, 'Keeper').getByRole('button', { name: 'Disconnect' }).click()
  const ask = confirmDialog(page, 'Keeper')
  await expect(ask).toContainText('It will lose access to your account at once.')
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(ask).toHaveCount(0)
  await expect(card(page, 'Keeper')).toBeVisible()
  expect((await grantsOf(user)).map((g) => g.client)).toEqual(['Keeper'])
})

test('WM-APP-008: confirming Disconnect deletes the grant, says so, and the card stays gone after a reload', async ({
  page,
}) => {
  const user = await withApp(page, 'Goner')
  await card(page, 'Goner').getByRole('button', { name: 'Disconnect' }).click()
  const deleted = page.waitForResponse(
    (r) => r.request().method() === 'DELETE' && r.url().includes('/api/v1/me/oauth/grants/'),
  )
  await confirmDialog(page, 'Goner').getByRole('button', { name: 'Disconnect', exact: true }).click()
  expect((await deleted).status()).toBe(204)
  await expect(page.getByRole('status').filter({ hasText: 'Goner disconnected' })).toBeVisible()
  await expect(card(page, 'Goner')).toHaveCount(0)
  await expect(page.getByText('No apps are connected.')).toBeVisible()
  await page.reload()
  await expect(page.getByText('No apps are connected.')).toBeVisible()
  expect(await grantsOf(user)).toEqual([])
})

test('WM-APP-009: a disconnected app loses its access token and its refresh token at once', async ({ page }) => {
  const user = await newUser('apps')
  const app = await connectApp(user, 'Token Holder', ['mail:read'])
  const mcp = (token: string) =>
    fetch(`${suiteUrl()}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      }),
    })
  expect((await mcp(app.accessToken)).status).toBe(200)
  await signIn(page, user, '#/settings/apps')
  await card(page, 'Token Holder').getByRole('button', { name: 'Disconnect' }).click()
  await confirmDialog(page, 'Token Holder').getByRole('button', { name: 'Disconnect', exact: true }).click()
  await expect(card(page, 'Token Holder')).toHaveCount(0)
  expect((await mcp(app.accessToken)).status).toBe(401)
  expect(app.refreshToken).toBeDefined()
  const refreshed = await fetch(`${suiteUrl()}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: app.refreshToken as string,
      client_id: app.clientId,
    }).toString(),
  })
  expect(refreshed.status).toBeGreaterThanOrEqual(400)
  expect(refreshed.status).toBeLessThan(500)
})

test('WM-APP-010: disconnecting a grant that is already gone counts as done', async ({ page, browser, watch }) => {
  watch.allow(/oauth\/grants\/.* 404/)
  const user = await withApp(page, 'Twin')
  const second = await (await browser.newContext({ serviceWorkers: 'block', baseURL: suiteUrl() })).newPage()
  await signIn(second, user, '#/settings/apps')
  await expect(card(second, 'Twin')).toBeVisible()
  await card(page, 'Twin').getByRole('button', { name: 'Disconnect' }).click()
  await confirmDialog(page, 'Twin').getByRole('button', { name: 'Disconnect', exact: true }).click()
  await expect(card(page, 'Twin')).toHaveCount(0)
  await card(second, 'Twin').getByRole('button', { name: 'Disconnect' }).click()
  const gone = second.waitForResponse((r) => r.request().method() === 'DELETE')
  await confirmDialog(second, 'Twin').getByRole('button', { name: 'Disconnect', exact: true }).click()
  expect((await gone).status()).toBe(404)
  await expect(second.getByRole('status').filter({ hasText: 'Twin disconnected' })).toBeVisible()
  await expect(card(second, 'Twin')).toHaveCount(0)
  await second.context().close()
})

test('WM-APP-011: a failed Disconnect shows the server status and the card remains', async ({ page, watch }) => {
  watch.allow(/oauth\/grants\/.* 500/)
  const user = await withApp(page, 'Stubborn')
  await page.route('**/api/v1/me/oauth/grants/*', (route) =>
    route.request().method() === 'DELETE' ? route.fulfill({ status: 500, body: 'boom' }) : route.fallback(),
  )
  await card(page, 'Stubborn').getByRole('button', { name: 'Disconnect' }).click()
  await confirmDialog(page, 'Stubborn').getByRole('button', { name: 'Disconnect', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: 'The server answered 500' })).toBeVisible()
  await expect(card(page, 'Stubborn')).toBeVisible()
  expect((await grantsOf(user)).map((g) => g.client)).toEqual(['Stubborn'])
})

test('WM-APP-012: a list that fails to load shows the server status and no empty-state text', async ({
  page,
  watch,
}) => {
  watch.allow(/oauth\/grants 500/)
  await signIn(page, ALICE)
  await page.route(GRANTS, (route) => route.fulfill({ status: 500, body: 'boom' }))
  await page.goto('/webmail/#/settings/apps')
  await expect(apps(page).getByRole('alert')).toHaveText('The server answered 500')
  await expect(apps(page).getByRole('listitem')).toHaveCount(0)
  await expect(page.getByText('No apps are connected.')).toHaveCount(0)
})

test('WM-APP-013: with no connected app the tab says so', async ({ page }) => {
  const user = await newUser('apps')
  await signIn(page, user, '#/settings/apps')
  await expect(page.getByText('No apps are connected.')).toBeVisible()
  await expect(apps(page).getByRole('listitem')).toHaveCount(0)
})

test('WM-APP-014: a server without the grants API says it does not offer connected apps', async ({ page, watch }) => {
  watch.allow(/oauth\/grants 404/)
  await page.goto(`${fakeUrl()}/webmail/`)
  await page.getByLabel('Email address').fill('alice@example.com')
  await page.getByLabel('Password').fill('alice-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await page.goto(`${fakeUrl()}/webmail/#/settings/apps`)
  await expect(apps(page).getByText('This server does not offer connected apps.')).toBeVisible()
  await expect(apps(page).getByRole('alert')).toHaveCount(0)
})

test('WM-APP-015: an app allowed on the consent page appears with the ticked scopes and the chosen history', async ({
  page,
  watch,
}) => {
  const user = await newUser('apps')
  await signIn(page, user)
  const base = suiteUrl()
  // nothing listens at the redirect address (port 9 is one Chrome refuses): the browser's arrival there ends the flow
  const redirect = 'http://127.0.0.1:8765/callback'
  watch.allow(/requestfailed: GET http:\/\/127\.0\.0\.1:8765\/callback/)
  const reg = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Browser App', redirect_uris: [redirect], application_type: 'native' }),
  })
  const { client_id } = (await reg.json()) as { client_id: string }
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  // the consent page has its own tab: it ends at an address nothing listens on
  const consent = await page.context().newPage()
  await consent.goto(
    `${base}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      resource: `${base}/mcp`,
      scope: 'mail:read mail:send calendar:read',
    })}`,
  )
  await expect(consent.getByText('Browser App wants to use Haraka MCP')).toBeVisible()
  await consent.getByRole('checkbox', { name: /Send mail as you/ }).check()
  await consent.getByRole('checkbox', { name: /Read your calendars/ }).uncheck()
  await consent.getByLabel('How much history can it see?').selectOption({ label: 'Last 30 days' })
  const returned = consent.waitForEvent('requestfailed', (r) => r.url().startsWith(redirect))
  await consent.getByRole('button', { name: 'Allow' }).click()
  const code = new URL((await returned).url()).searchParams.get('code') as string
  await consent.close()
  // the grant exists once the app has traded the code for its tokens
  const token = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id,
      redirect_uri: redirect,
      resource: `${base}/mcp`,
    }).toString(),
  })
  expect(token.status).toBe(200)
  await page.goto('/webmail/#/settings/apps')
  const app = card(page, 'Browser App')
  await expect(app.getByRole('list', { name: 'Access' }).getByRole('listitem')).toHaveText(['Read mail', 'Send mail'])
  await expect(app).toContainText('Limited to the last 30 days of mail.')
})

test('WM-APP-016: consenting again to the same app keeps one card, widens its scopes and takes the newest history', async ({
  page,
}) => {
  const user = await newUser('apps')
  const first = await connectApp(user, 'Returning App', ['mail:read'], { history: '90' })
  await connectApp(user, 'Returning App', ['calendar:read'], { clientId: first.clientId, history: '7' })
  await signIn(page, user, '#/settings/apps')
  await expect(page.getByRole('listitem', { name: 'Returning App' })).toHaveCount(1)
  const scopes = card(page, 'Returning App').getByRole('list', { name: 'Access' }).getByRole('listitem')
  expect((await scopes.allInnerTexts()).sort()).toEqual(['Read calendars', 'Read mail'])
  await expect(card(page, 'Returning App')).toContainText('Limited to the last 7 days of mail.')
  await connectApp(user, 'Returning App', ['mail:send'], { clientId: first.clientId, history: 'all' })
  await page.reload()
  await expect(page.getByRole('listitem', { name: 'Returning App' })).toHaveCount(1)
  expect((await scopes.allInnerTexts()).sort()).toEqual(['Read calendars', 'Read mail', 'Send mail'])
  await expect(card(page, 'Returning App')).not.toContainText('Limited to')
})

test('WM-APP-017: the admin UI My account page lists the apps in raw scope names and disconnects one after Confirm', async ({
  page,
}) => {
  const user = await newUser('apps')
  await connectApp(user, 'Admin View App', ['mail:read', 'calendar:read'], { history: '30' })
  await signIn(page, user)
  await page.getByRole('button', { name: `Account ${user.username}` }).click()
  await page.getByRole('menuitem', { name: 'Account & security' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  const region = page.getByRole('region', { name: 'Connected apps' })
  await expect(region.getByRole('columnheader')).toHaveText(['App', 'Access', 'Connected', 'Last used', 'Actions'])
  const row = region.getByRole('row').filter({ hasText: 'Admin View App' })
  await expect(row).toContainText('mail:read, calendar:read')
  await expect(row).toContainText('limited to the last 30 days')
  await row.getByRole('button', { name: 'Disconnect' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Disconnected Admin View App' })).toBeVisible()
  await expect(region.getByText('No connected apps.')).toBeVisible()
  expect(await grantsOf(user)).toEqual([])
})
