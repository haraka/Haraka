import { assertWcagContrast } from '../../webmail/support.ts'
import { evidence, expect, listRows, suiteSignIn, test } from './kit.ts'
import { useSuite } from './suite.ts'

useSuite({
  prepare: async (s) =>
    void (await s.mail([
      { subject: 'Theme check', at: '2026-11-03T10:00:00Z', from: 'Dana Scully <dana@example.org>' },
      { subject: 'Another one', at: '2026-11-02T10:00:00Z', seen: false },
    ])),
})

const stored = (page: import('@playwright/test').Page, key: string) =>
  page.evaluate((k) => localStorage.getItem(k), key)
const theme = (page: import('@playwright/test').Page) => page.evaluate(() => document.documentElement.dataset.theme)
const background = (page: import('@playwright/test').Page) =>
  page.evaluate(() => getComputedStyle(document.body).backgroundColor)

test('WM-THM-001: the account menu and Settings choose system, light or dark; the choice is stored and applied', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await suiteSignIn(page)
  await expect(page.locator('meta[name=color-scheme]')).toHaveAttribute('content', 'light dark')
  expect(await theme(page)).toBeUndefined()
  expect(await stored(page, 'webmail.theme')).toBeNull()
  const pick = async (name: string) => {
    await page.getByRole('button', { name: /^Account / }).click()
    await page.getByRole('menuitem', { name: 'Appearance' }).click()
    await page.getByRole('menuitemcheckbox', { name }).click()
  }
  await pick('Dark')
  expect(await theme(page)).toBe('dark')
  expect(await stored(page, 'webmail.theme')).toBe('dark')
  expect(await background(page)).toBe('rgb(20, 23, 30)')
  await page.reload()
  await expect(listRows(page).first()).toBeVisible()
  expect(await theme(page)).toBe('dark')
  await pick('Light')
  expect(await theme(page)).toBe('light')
  expect(await stored(page, 'webmail.theme')).toBe('light')
  await page.emulateMedia({ colorScheme: 'dark' })
  expect(await background(page), 'an explicit light overrides a dark system').toBe('rgb(255, 255, 255)')
  await pick('Match the system')
  expect(await theme(page)).toBeUndefined()
  expect(await stored(page, 'webmail.theme')).toBeNull()
  expect(await background(page)).toBe('rgb(20, 23, 30)')
  await page.emulateMedia({ colorScheme: 'light' })
  expect(await background(page)).toBe('rgb(255, 255, 255)')
  // Settings → Appearance shows the same state as the menu
  await page.goto('/webmail/#/settings/appearance')
  await expect(page.getByLabel('Match the system')).toBeChecked()
  await page.getByLabel('Dark').check()
  expect(await stored(page, 'webmail.theme')).toBe('dark')
  await page.getByRole('button', { name: /^Account / }).click()
  await page.getByRole('menuitem', { name: 'Appearance' }).click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true')
})

test('WM-THM-002: the reading pane, the sidebar, the compose mode, the week start and the Files pane are remembered across a reload', async ({
  page,
}) => {
  await suiteSignIn(page)
  const reload = async () => {
    await page.reload()
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  }
  await page.getByRole('button', { name: 'Show the reading pane' }).click()
  await page.getByRole('button', { name: 'Hide the sidebar' }).click()
  await page.keyboard.press('c')
  await page.getByRole('region', { name: 'Compose' }).getByRole('button', { name: 'Rich text' }).click()
  await page.keyboard.press('Escape')
  expect(await stored(page, 'webmail.pane')).toBe('right')
  expect(await stored(page, 'webmail.sidebar')).toBe('hidden')
  expect(await stored(page, 'webmail.compose')).toBe('rich')
  await reload()
  await expect(page.getByRole('button', { name: 'Hide the reading pane' })).toBeVisible()
  await expect(page.locator('.sidebar')).toBeHidden()
  await page.keyboard.press('c')
  await expect(page.getByRole('region', { name: 'Compose' }).getByRole('toolbar', { name: 'Formatting' })).toBeVisible()
  await page.keyboard.press('Escape')
  // week start: Monday first after the choice, and still after a reload
  await page.goto('/webmail/#/calendar')
  await page.getByRole('button', { name: 'Month' }).click()
  await page.getByRole('button', { name: 'Options' }).click()
  await page.getByRole('menuitem', { name: /Week starts|First day of the week/ }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Monday' }).click()
  expect(await stored(page, 'webmail.weekStart')).toBe('1')
  const firstColumn = () => page.locator('.month-head').first().textContent()
  await expect.poll(firstColumn).toMatch(/Mon/)
  await reload()
  await expect.poll(firstColumn).toMatch(/Mon/)
  // Files: the details pane
  await page.goto('/webmail/#/files')
  await expect(page.getByRole('searchbox', { name: 'Search files' })).toBeVisible()
  await page.keyboard.press('i')
  await expect.poll(() => stored(page, 'webmail.filesPane')).toBe('right')
  await page.keyboard.press('i')
  await expect.poll(() => stored(page, 'webmail.filesPane')).toBeNull()
  // display preferences only: nothing else of the session is kept in the device's storage
  const keys = await page.evaluate(() => Object.keys(localStorage).sort())
  for (const key of keys) expect(key, key).toMatch(/^(webmail\.|haraka\.)/)
})

const TABS = [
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
]

test('WM-THM-004: every Settings tab and the open menus meet WCAG AA contrast in light and dark', async ({ page }) => {
  await suiteSignIn(page)
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.goto('/webmail/#/settings')
    await expect(page.getByRole('heading', { name: 'Identities & signatures' })).toBeVisible()
    for (const tab of TABS) {
      await page.getByLabel('Settings').getByRole('button', { name: tab, exact: true }).click()
      await expect(page.getByText(/^(Loading|Checking)/)).toHaveCount(0)
      await assertWcagContrast(page, `settings ${tab} (${scheme})`)
    }
    await page.goto('/webmail/#/')
    await expect(listRows(page).first()).toBeVisible()
    await page.getByRole('button', { name: /^Account / }).click()
    await page.mouse.move(5, 500)
    await assertWcagContrast(page, `account menu (${scheme})`)
    await page.keyboard.press('Escape')
    await listRows(page).first().click({ button: 'right' })
    await assertWcagContrast(page, `row menu (${scheme})`)
    await page.keyboard.press('Escape')
    await page.keyboard.press('?')
    await assertWcagContrast(page, `shortcut help (${scheme})`)
    await page.keyboard.press('Escape')
  }
})

test('WM-THM-004: the initial on the account button stays readable under the pointer', async ({ page }) => {
  test.fail(true, 'BUG w1-shell-02: the account avatar initial turns near-black on dark blue (2.7:1) on hover')
  await suiteSignIn(page)
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.getByRole('button', { name: /^Account / }).hover()
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)))
    await evidence(page, 'w1-shell-02')
    await assertWcagContrast(page, `account button hovered (${scheme})`)
  }
})
