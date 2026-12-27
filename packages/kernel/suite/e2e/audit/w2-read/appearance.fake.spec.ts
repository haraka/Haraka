import { fakeTest as test, evidence, expect, knownBug } from './fixtures.ts'
import { login, reset } from '../../webmail/support.ts'
import type { Page } from '@playwright/test'

test.beforeEach(async ({ request }) => reset(request))

const TAB = '/webmail/#/settings/appearance'
const bg = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
const html = (page: Page) => page.locator('html')
const stored = (page: Page) => page.evaluate(() => localStorage.getItem('webmail.theme'))

async function accountTheme(page: Page, choice: 'Match the system' | 'Light' | 'Dark'): Promise<void> {
  await page.getByRole('button', { name: /^Account / }).click()
  await page.getByRole('menuitem', { name: 'Appearance' }).click()
  await page.getByRole('menuitemcheckbox', { name: choice }).click()
}

test('WM-APR-001: the Appearance tab has the language select with its help, and three theme radios', async ({
  page,
}) => {
  await login(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Appearance' }).click()
  await expect(page).toHaveURL(/#\/settings\/appearance$/)
  await expect(page.getByLabel('Language')).toBeVisible()
  await expect(
    page.getByText('Automatic follows your browser’s language. Your choice applies on every device you sign in on.'),
  ).toBeVisible()
  await expect(page.getByRole('radio')).toHaveCount(3)
  for (const name of ['Match the system', 'Light', 'Dark'])
    await expect(page.getByRole('radio', { name, exact: true })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Match the system' })).toBeChecked()
})

test('WM-APR-002 and WM-APR-003 and WM-APR-004: Light and Dark set data-theme, the colour and the stored choice; Match the system undoes both', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await login(page)
  await page.goto(TAB)
  await page.getByRole('radio', { name: 'Dark', exact: true }).check()
  await expect(html(page)).toHaveAttribute('data-theme', 'dark')
  expect(await bg(page)).toBe('rgb(20, 23, 30)')
  expect(await stored(page)).toBe('dark')
  await page.reload()
  await expect(page.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked()
  await expect(html(page)).toHaveAttribute('data-theme', 'dark')

  await page.emulateMedia({ colorScheme: 'dark' })
  await page.getByRole('radio', { name: 'Light', exact: true }).check()
  await expect(html(page)).toHaveAttribute('data-theme', 'light')
  expect(await bg(page)).toBe('rgb(255, 255, 255)')
  expect(await stored(page)).toBe('light')
  await page.reload()
  await expect(page.getByRole('radio', { name: 'Light', exact: true })).toBeChecked()
  expect(await bg(page)).toBe('rgb(255, 255, 255)')

  await page.getByRole('radio', { name: 'Match the system', exact: true }).check()
  expect(await html(page).getAttribute('data-theme')).toBeNull()
  expect(await stored(page)).toBeNull()
  expect(await bg(page)).toBe('rgb(20, 23, 30)')
  // and it follows the system live
  await page.emulateMedia({ colorScheme: 'light' })
  await expect.poll(() => bg(page)).toBe('rgb(255, 255, 255)')
})

test('WM-APR-005: the account menu has Appearance with Light, Dark and Match the system; the current one is checked', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await login(page)
  const open = async () => {
    await page.getByRole('button', { name: /^Account / }).click()
    await page.getByRole('menuitem', { name: 'Appearance' }).click()
  }
  await open()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Match the system' })).toHaveAttribute('aria-checked', 'true')
  await page.getByRole('menuitemcheckbox', { name: 'Light' }).click()
  await expect(html(page)).toHaveAttribute('data-theme', 'light')
  expect(await stored(page)).toBe('light')
  await open()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Light' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByRole('menuitemcheckbox', { name: 'Dark' })).toHaveAttribute('aria-checked', 'false')
  await page.getByRole('menuitemcheckbox', { name: 'Dark' }).click()
  await expect(html(page)).toHaveAttribute('data-theme', 'dark')
  expect(await bg(page)).toBe('rgb(20, 23, 30)')
  await open()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true')
  await page.getByRole('menuitemcheckbox', { name: 'Match the system' }).click()
  expect(await html(page).getAttribute('data-theme')).toBeNull()
})

test('WM-APR-006: the radios follow a theme chosen in the account menu while the tab is open', async ({ page }) => {
  knownBug(
    'BUG w2-read-06: the Appearance radios read the theme once, so a change from the account menu leaves them stale',
  )
  await page.emulateMedia({ colorScheme: 'light' })
  await login(page)
  await page.goto(TAB)
  await expect(page.getByRole('radio', { name: 'Match the system' })).toBeChecked()
  await accountTheme(page, 'Dark')
  await expect(html(page)).toHaveAttribute('data-theme', 'dark')
  try {
    await expect(page.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked({ timeout: 2000 })
  } catch (err) {
    await evidence(page, 'w2-read-06')
    throw err
  }
})

test('WM-APR-007: the theme belongs to the device: a second browser context is not dark', async ({
  page,
  browser,
  baseURL,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await login(page)
  await page.goto(TAB)
  await page.getByRole('radio', { name: 'Dark', exact: true }).check()
  await expect(html(page)).toHaveAttribute('data-theme', 'dark')
  const other = await browser.newContext({ baseURL: baseURL as string, locale: 'en-US', colorScheme: 'light' })
  try {
    const second = await other.newPage()
    await login(second)
    expect(await html(second).getAttribute('data-theme')).toBeNull()
    expect(await bg(second)).toBe('rgb(255, 255, 255)')
  } finally {
    await other.close()
  }
})

test('WM-APR-008: a remembered theme is applied before sign-in', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('webmail.theme', 'dark'))
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/webmail/')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expect(html(page)).toHaveAttribute('data-theme', 'dark')
  expect(await bg(page)).toBe('rgb(20, 23, 30)')
})

test('WM-APR-009: the language select offers Automatic, English and Français (Canada) and says what Automatic does', async ({
  page,
}) => {
  await login(page)
  await page.goto(TAB)
  const options = page.locator('select[name=language] option')
  await expect(options).toHaveText(['Automatic', 'English', 'Français (Canada)'])
  expect(await options.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value))).toEqual(['', 'en', 'fr-CA'])
  await expect(
    page.getByText('Automatic follows your browser’s language. Your choice applies on every device you sign in on.'),
  ).toBeVisible()
})

test('WM-APR-018: switching language rewrites the tab title: the Inbox is named in French', async ({
  page,
  request,
}) => {
  await login(page)
  const unread = Number(await page.locator('[data-role=inbox] .count').textContent())
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page).toHaveTitle(`Inbox (${unread}) – Haraka Webmail`)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByLabel('Language').selectOption('fr-CA')
  await page.evaluate(() => {
    location.hash = '#/'
  })
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page).toHaveTitle(new RegExp(`^Boîte de réception \\(${unread}\\) – `))
  void request
})

test('WM-APR-019: a server without the webmail capability: the language still switches, on this device only, with no error', async ({
  page,
  startFake,
}) => {
  const fake = await startFake({ noImageProxy: true })
  await page.goto(`${fake.url}/webmail/`)
  await page.getByLabel('Email address').fill('alice@example.com')
  await page.getByLabel('Password').fill('alice-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await page.goto(`${fake.url}${TAB}`)
  await page.getByLabel('Language').selectOption('fr-CA')
  await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
  await expect(page.locator('.toast.error')).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('haraka.language'))).toBe('fr-CA')
  await page.reload()
  await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
})

test('WM-APR-020: a language the server will not save shows its error; the page keeps the language on this device', async ({
  page,
}) => {
  await login(page)
  await page.goto(TAB)
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, { accountId: string }, string][] }
    const call = body.methodCalls.find((c) => c[0] === 'WebmailSettings/set')
    if (call === undefined) return route.fallback()
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        methodResponses: [
          [
            'WebmailSettings/set',
            {
              accountId: call[1].accountId,
              oldState: '1',
              newState: '1',
              notUpdated: { singleton: { type: 'serverFail', description: 'The language store is full' } },
            },
            call[2],
          ],
        ],
        sessionState: 'x',
      }),
    })
  })
  await page.getByLabel('Language').selectOption('fr-CA')
  await expect(page.locator('.toast.error')).toContainText('The language store is full')
  await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
  expect(await page.evaluate(() => localStorage.getItem('haraka.language'))).toBe('fr-CA')
})
