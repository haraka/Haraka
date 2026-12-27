import type { Page } from '@playwright/test'
import {
  ALICE,
  connectApp,
  createAppPassword,
  expect,
  mailAppStatus,
  newUser,
  OPERATOR,
  sessionAlive,
  signIn,
  suiteUrl,
  test,
  webSession,
} from './support.ts'

test.use({ serviceWorkers: 'block' })

const account = (page: Page, user: string) => page.getByRole('button', { name: new RegExp(`^Account ${user}`) })
const mcpStatus = async (token: string) =>
  (
    await fetch(`${suiteUrl()}/mcp`, {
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
  ).status

test('WM-SEC-021: the account button shows the first letter of the address, named and titled with it', async ({
  page,
}) => {
  await signIn(page, ALICE)
  const button = page.getByRole('button', { name: `Account ${ALICE.username}`, exact: true })
  await expect(button).toHaveText('A')
  await expect(button).toHaveAttribute('title', ALICE.username)
  await expect(button).toHaveClass(/account/)
  await expect(page.locator('.todo-dot')).toHaveCount(0)
})

test('WM-SEC-022: the account menu lists the address, Settings, shortcuts, Appearance, Account & security and Sign out', async ({
  page,
}) => {
  await signIn(page, ALICE)
  await account(page, ALICE.username).click()
  const menu = page.getByRole('menu', { name: 'Account' })
  await expect(menu).toBeVisible()
  const items = menu.getByRole('menuitem')
  await expect(items).toHaveText([
    ALICE.username,
    'Settings',
    /^Keyboard shortcuts\s*\?$/,
    /^Appearance/,
    'Account & security',
    'Sign out',
  ])
  await expect(items.first()).toHaveAttribute('aria-disabled', 'true')
  await expect(menu.getByRole('menuitem', { name: 'Admin panel' })).toHaveCount(0)
  await menu.getByRole('menuitem', { name: /^Appearance/ }).hover()
  const choices = page.locator('.ctx-menu').getByText(/^(Match the system|Light|Dark)$/)
  await expect(choices).toHaveText(['Match the system', 'Light', 'Dark'])
  await choices.nth(2).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(page.getByRole('menu')).toHaveCount(0)
})

test('WM-SEC-024: with the admin UI unreachable the menu has no Account & security and no Admin panel', async ({
  page,
  watch,
}) => {
  watch.allow(/admin\/config\.json 404/)
  await page.route('**/admin/config.json', (route) => route.fulfill({ status: 404, body: 'gone' }))
  await signIn(page, OPERATOR)
  await account(page, OPERATOR.username).click()
  const menu = page.getByRole('menu', { name: 'Account' })
  await expect(menu.getByRole('menuitem', { name: 'Sign out' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Account & security' })).toHaveCount(0)
  await expect(menu.getByRole('menuitem', { name: 'Admin panel' })).toHaveCount(0)
})

test('WM-SEC-026: Sign out posts the logout, shows the sign-in form, ends the server session and stays out after a reload', async ({
  page,
}) => {
  const user = await newUser('sec')
  await signIn(page, user)
  const cookie = (await page.context().cookies()).find((c) => c.name === '__Host-haraka_session')
  const live = `${cookie?.name}=${cookie?.value}`
  expect(await sessionAlive(live)).toBe(true)
  await account(page, user.username).click()
  const logout = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/auth/logout'))
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await logout
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(page.locator('.app[data-status=ready]')).toHaveCount(0)
  expect(await sessionAlive(live)).toBe(false)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
})

test('WM-SEC-027: the Sign out everywhere tab has its heading, its help and a red button', async ({ page }) => {
  await signIn(page, ALICE, '#/settings/sessions')
  const body = page.locator('.settings-body')
  await expect(body.getByRole('heading', { name: 'Sign out everywhere', level: 2 })).toBeVisible()
  await expect(
    body.getByText(
      /^Signs out every browser and device on this account, this one too, disconnects connected apps and revokes app passwords\. Your password stays\./,
    ),
  ).toBeVisible()
  const button = body.getByRole('button', { name: 'Sign out everywhere' })
  await expect(button).toBeEnabled()
  const [r, g, b] = (await button
    .evaluate((e) => getComputedStyle(e).backgroundColor.match(/[\d.]+/g) ?? [])
    .then((v) => v.map(Number))) as [number, number, number]
  const text = (await button.evaluate((e) => getComputedStyle(e).color.match(/[\d.]+/g) ?? [])).map(Number) as [
    number,
    number,
    number,
  ]
  // red either as the fill or as the text of an outlined button
  expect(
    (r > g + 40 && r > b + 40) || (text[0] > text[1] + 40 && text[0] > text[2] + 40),
    `a red button: fill ${r},${g},${b} text ${text}`,
  ).toBe(true)
})

test('WM-SEC-028: Sign out everywhere asks first; Cancel sends nothing and keeps the session', async ({ page }) => {
  const user = await newUser('sec')
  await signIn(page, user, '#/settings/sessions')
  const posts: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/auth/')) posts.push(r.url())
  })
  await page.locator('.settings-body').getByRole('button', { name: 'Sign out everywhere' }).click()
  const ask = page.getByRole('dialog', { name: 'Sign out everywhere?' })
  await expect(ask).toContainText('You will need to sign in again on every device.')
  await expect(ask.getByRole('button', { name: 'Sign out everywhere', exact: true })).toHaveClass(/danger/)
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  expect(posts).toEqual([])
})

test('WM-SEC-029: confirming ends every session, app password and connected app, and shows the sign-in form', async ({
  page,
  browser,
}) => {
  const user = await newUser('sec')
  const secret = await createAppPassword(user, 'Phone')
  const app = await connectApp(user, 'Everywhere App', ['mail:read'])
  const elsewhere = await webSession(user)
  const other = await (await browser.newContext({ serviceWorkers: 'block', baseURL: suiteUrl() })).newPage()
  await signIn(other, user)
  expect(await mailAppStatus(user, secret)).toBe(200)
  expect(await mcpStatus(app.accessToken)).toBe(200)

  await signIn(page, user, '#/settings/sessions')
  await page.locator('.settings-body').getByRole('button', { name: 'Sign out everywhere' }).click()
  const post = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/auth/sign-out-everywhere'))
  await page
    .getByRole('dialog', { name: 'Sign out everywhere?' })
    .getByRole('button', { name: 'Sign out everywhere', exact: true })
    .click()
  await post
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(page.locator('.app[data-status=ready]')).toHaveCount(0)

  expect(await sessionAlive(elsewhere.cookie)).toBe(false)
  await other.reload()
  await expect(other.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  expect(await mailAppStatus(user, secret), 'the app password').toBe(401)
  expect(await mcpStatus(app.accessToken), 'the connected app').toBe(401)
  // the password stays
  expect(await mailAppStatus(user, user.password)).toBe(200)
  await other.context().close()
})

test('WM-SEC-030: a failed Sign out everywhere shows the status and the button works again', async ({
  page,
  watch,
}) => {
  watch.allow(/sign-out-everywhere 500/)
  const user = await newUser('sec')
  await signIn(page, user, '#/settings/sessions')
  await page.route('**/auth/sign-out-everywhere', (route) => route.fulfill({ status: 500, body: 'boom' }))
  const button = page.locator('.settings-body').getByRole('button', { name: 'Sign out everywhere' })
  await button.click()
  await page
    .getByRole('dialog', { name: 'Sign out everywhere?' })
    .getByRole('button', { name: 'Sign out everywhere', exact: true })
    .click()
  await expect(page.getByRole('status').filter({ hasText: 'Signing out everywhere failed (500)' })).toBeVisible()
  await expect(button).toBeEnabled()
  await expect(page.locator('.settings-body')).toBeVisible()
  expect(await sessionAlive((await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join('; '))).toBe(true)
})
