import { expect, type Page, test } from '@playwright/test'
import { login, reset, serverState } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const rail = (page: Page) => page.getByRole('navigation', { name: 'Apps' })
const mailTab = (page: Page) => rail(page).getByRole('tab', { name: /^Mail/ })
const pill = (page: Page) => mailTab(page).locator('.app-unread')
const folders = (page: Page) => page.getByRole('banner').getByRole('button', { name: /^Folders/ })
const goTo = (page: Page, hash: string) =>
  page.evaluate((h) => {
    location.hash = h
  }, hash)

/** The Inbox count the sidebar shows, read before the user leaves Mail. */
async function sidebarCount(page: Page): Promise<number> {
  return Number(await page.locator('[data-role=inbox] .count').textContent())
}

async function shows(page: Page, count: number, text = String(count)): Promise<void> {
  await expect(mailTab(page)).toHaveAccessibleName(`Mail, ${count} unread`)
  await expect(pill(page)).toHaveText(text)
  await expect(pill(page)).toHaveAttribute('aria-hidden', 'true')
}

async function showsNothing(page: Page): Promise<void> {
  await expect(mailTab(page)).toHaveAccessibleName('Mail')
  await expect(pill(page)).toHaveCount(0)
}

test('in Calendar the Mail icon shows the unread conversations of the Inbox', async ({ page }) => {
  await login(page)
  const unread = await sidebarCount(page)
  expect(unread).toBeGreaterThan(0)
  await showsNothing(page)
  await goTo(page, '#/calendar')
  await expect(page.getByRole('searchbox', { name: 'Search calendar' })).toBeVisible()
  await shows(page, unread)
})

test('Contacts and Files show it too', async ({ page }) => {
  await login(page)
  const unread = await sidebarCount(page)
  await goTo(page, '#/contacts')
  await shows(page, unread)
  await goTo(page, '#/files')
  await shows(page, unread)
})

test('a message delivered while in Calendar raises it', async ({ page, request }) => {
  await login(page)
  const unread = await sidebarCount(page)
  await goTo(page, '#/calendar')
  await shows(page, unread)
  await expect.poll(async () => (await serverState(request)).pushStreams).toBeGreaterThan(0)
  await request.post('/__test/deliver', { data: { subject: 'Arrived while in Calendar' } })
  await shows(page, unread + 1)
})

test('opening Mail hides it', async ({ page }) => {
  await login(page)
  await goTo(page, '#/calendar')
  await expect(pill(page)).toHaveCount(1)
  await goTo(page, '#/')
  await showsNothing(page)
})

test('reading everything elsewhere hides it', async ({ page, request, browser, baseURL }) => {
  await login(page)
  await goTo(page, '#/calendar')
  await expect(pill(page)).toHaveCount(1)
  await expect.poll(async () => (await serverState(request)).pushStreams).toBeGreaterThan(0)
  const window = await browser.newContext({ baseURL })
  const other = await window.newPage()
  await login(other)
  await other.keyboard.press('Shift+C')
  await showsNothing(page)
  await window.close()
})

test('with nothing unread it shows nothing', async ({ page, request }) => {
  await reset(request, 0)
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill('alice@example.com')
  await page.getByLabel('Password').fill('alice-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await goTo(page, '#/calendar')
  await expect(page.getByRole('searchbox', { name: 'Search calendar' })).toBeVisible()
  await showsNothing(page)
})

test('above 99 it reads 99+', async ({ page, request }) => {
  await Promise.all(
    Array.from({ length: 100 }, (_, i) => request.post('/__test/deliver', { data: { subject: `Bulk ${i}` } })),
  )
  await login(page)
  const unread = await sidebarCount(page)
  expect(unread).toBeGreaterThan(99)
  await goTo(page, '#/calendar')
  await shows(page, unread, '99+')
})

test('on a phone the Folders button, which opens the drawer with the apps, carries it', async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) > 700, 'phones only')
  await login(page)
  const unread = await sidebarCount(page)
  await expect(folders(page)).toHaveAccessibleName('Folders')
  await goTo(page, '#/calendar')
  await expect(folders(page)).toHaveAccessibleName(`Folders, ${unread} unread in Mail`)
  await folders(page).click()
  await expect(mailTab(page)).toBeInViewport()
  await shows(page, unread)
})

test.describe('narrow window: the rail is in the drawer and the app name is the switcher', () => {
  test.use({ viewport: { width: 900, height: 800 } })

  test('the switcher and its Mail entry show it', async ({ page }, info) => {
    test.skip(info.project.name !== 'chromium', 'desktop browser')
    await login(page)
    const unread = await sidebarCount(page)
    await goTo(page, '#/contacts')
    const name = page.getByRole('button', { name: 'Contacts', exact: true })
    await expect(name.locator('.app-unread')).toHaveText(String(unread))
    await name.click()
    await expect(page.getByRole('menuitemcheckbox', { name: /^Mail/ })).toHaveAccessibleName(`Mail ${unread} unread`)
  })
})

test('screenshots', async ({ page }, info) => {
  const dir = process.env.MAIL_INDICATOR_SHOTS
  test.skip(dir === undefined, 'MAIL_INDICATOR_SHOTS=<dir> takes them')
  await login(page)
  await goTo(page, '#/contacts')
  await expect(pill(page)).toHaveCount(1)
  const phone = (page.viewportSize()?.width ?? 0) <= 700
  const shoot = async (name: string): Promise<void> => {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme })
      await page.screenshot({ path: `${dir}/${info.project.name}-${scheme}-${name}.png`, scale: 'css' })
    }
  }
  await shoot('contacts')
  if (!phone) return
  await folders(page).click()
  await expect(mailTab(page)).toBeInViewport()
  await shoot('contacts-drawer')
})
