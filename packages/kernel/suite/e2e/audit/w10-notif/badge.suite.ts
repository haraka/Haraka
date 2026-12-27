import type { BrowserContext, Page } from '@playwright/test'
import { expect, newUser, putMail, signIn, test } from './support.ts'

/** The app icon of the OS: `setAppBadge` and `clearAppBadge` write the number to sessionStorage. */
const withBadgingApi = (context: BrowserContext) =>
  context.addInitScript(() => {
    const write = (n: number): Promise<void> => {
      sessionStorage.setItem('appBadge', String(n))
      return Promise.resolve()
    }
    Object.defineProperty(navigator, 'setAppBadge', { configurable: true, value: (n = 0) => write(n) })
    Object.defineProperty(navigator, 'clearAppBadge', { configurable: true, value: () => write(0) })
  })

const badge = (page: Page) => page.evaluate(() => Number(sessionStorage.getItem('appBadge') ?? 0))
const SETTING = 'Show unread count on the app icon'

test('WM-NTF-021: the badge setting belongs to the device, not the account', async ({ browser, baseURL }) => {
  const user = await newUser('ntf')
  await putMail(user, 'Unread one')
  await putMail(user, 'Unread two')
  const device = async () => {
    const context = await browser.newContext({ baseURL })
    await withBadgingApi(context)
    const page = await context.newPage()
    await signIn(page, user)
    return page
  }
  const first = await device()
  await expect.poll(() => badge(first)).toBe(2)
  await first.goto('/webmail/#/settings/notifications')
  await first.getByLabel(SETTING).uncheck()
  await expect.poll(() => badge(first)).toBe(0)
  await first.reload()
  await expect(first.getByLabel(SETTING)).not.toBeChecked()

  // a second device with the same account still has the badge, and the box ticked
  const second = await device()
  await expect.poll(() => badge(second)).toBe(2)
  await second.goto('/webmail/#/settings/notifications')
  await expect(second.getByLabel(SETTING)).toBeChecked()
  await first.context().close()
  await second.context().close()
})
