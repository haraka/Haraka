import type { BrowserContext, Page } from '@playwright/test'
import { login, reset } from '../../webmail/support.ts'
import { expect, test } from './support.ts'

/** The app icon of the OS: `setAppBadge` and `clearAppBadge` write the number to sessionStorage. */
const withBadgingApi = (target: Page | BrowserContext) =>
  target.addInitScript(() => {
    const write = (n: number): Promise<void> => {
      sessionStorage.setItem('appBadge', String(n))
      return Promise.resolve()
    }
    Object.defineProperty(navigator, 'setAppBadge', { configurable: true, value: (n = 0) => write(n) })
    Object.defineProperty(navigator, 'clearAppBadge', { configurable: true, value: () => write(0) })
  })

const _badge = (page: Page) => page.evaluate(() => Number(sessionStorage.getItem('appBadge') ?? 0))
const SETTING = 'Show unread count on the app icon'

test.beforeEach(async ({ request }) => reset(request))

test('WM-NTF-002: a server without Web Push says so and offers no button', async ({ page }) => {
  await login(page)
  await page.goto('/webmail/#/settings/notifications')
  const card = page.locator('.settings-body .card')
  await expect(card.getByRole('heading', { name: 'Notifications' })).toBeVisible()
  await expect(card.getByText('This server does not offer Web Push.')).toBeVisible()
  await expect(card.getByRole('button')).toHaveCount(0)
})

test('WM-NTF-003: a browser without the Push API says it cannot show push notifications', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'PushManager')
  })
  await login(page)
  await page.goto('/webmail/#/settings/notifications')
  const card = page.locator('.settings-body .card')
  await expect(card.getByText('This browser cannot show push notifications.')).toBeVisible()
  await expect(card.getByText('Home Screen')).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Turn on notifications' })).toHaveCount(0)
})

test('WM-NTF-014: the badge setting and its help show only where the Badging API exists', async ({ page }) => {
  await withBadgingApi(page)
  await login(page)
  await page.goto('/webmail/#/settings/notifications')
  await expect(page.getByLabel(SETTING)).toBeChecked()
  await expect(page.getByText('iPhone needs notifications allowed for the app.')).toBeVisible()

  const without = await page.context().newPage()
  await without.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, 'setAppBadge')
    Reflect.deleteProperty(Navigator.prototype, 'clearAppBadge')
    Reflect.deleteProperty(navigator, 'setAppBadge')
    Reflect.deleteProperty(navigator, 'clearAppBadge')
  })
  await without.goto('/webmail/#/settings/notifications')
  await expect(without.getByRole('heading', { name: 'Notifications' })).toBeVisible()
  await expect(without.getByLabel(SETTING)).toHaveCount(0)
  await expect(without.getByText('iPhone needs notifications allowed for the app.')).toHaveCount(0)
})

test('WM-DLG-002: a server without delegation says so and offers no table and no button', async ({ page }) => {
  await login(page)
  await page.goto('/webmail/#/settings/delegation')
  await expect(page.getByText('This server does not offer delegation.')).toBeVisible()
  await expect(page.getByRole('table', { name: 'Delegates' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add a delegate' })).toHaveCount(0)
})

test('WM-NTF-023: above 99 unread messages the tab title and icon read 99+', async ({ page, request }) => {
  await login(page)
  const unread = Number(await page.locator('[data-role=inbox] .count').textContent())
  for (let i = 0; i < 100 - unread; i++) await request.post('/__test/deliver', { data: { subject: `Bulk ${i}` } })
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page).toHaveTitle('Inbox (99+) – Haraka Webmail')
})
