import { expect, type Page, test } from '@playwright/test'
import { login, reset, rows, serverState } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

/**
 * The app icon of the OS: `setAppBadge` and `clearAppBadge` write the number to sessionStorage, so it outlives a reload
 * like the real badge. Absent in WebKit and old Chromium, so the page under test always gets this one.
 */
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const write = (call: string, n: number): Promise<void> => {
      sessionStorage.setItem('appBadge', String(n))
      const log = JSON.parse(sessionStorage.getItem('appBadgeCalls') ?? '[]') as string[]
      sessionStorage.setItem('appBadgeCalls', JSON.stringify([...log, call]))
      return Promise.resolve()
    }
    Object.defineProperty(navigator, 'setAppBadge', { configurable: true, value: (n = 0) => write(`set ${n}`, n) })
    Object.defineProperty(navigator, 'clearAppBadge', { configurable: true, value: () => write('clear', 0) })
  })
})

const badge = (page: Page) => page.evaluate(() => Number(sessionStorage.getItem('appBadge') ?? 0))
const calls = (page: Page) =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem('appBadgeCalls') ?? '[]') as string[])

async function unreadInbox(request: Parameters<typeof serverState>[0]): Promise<number> {
  return (await serverState(request)).emails.filter((e) => e.mailboxes.includes('Inbox') && !e.keywords.$seen).length
}

const SETTING = 'Show unread count on the app icon'

async function openNotificationSettings(page: Page): Promise<void> {
  await page.evaluate(() => {
    location.hash = '#/settings/notifications'
  })
  await expect(page.getByLabel(SETTING)).toBeVisible()
}

test('after sign-in the badge is the unread emails of the Inbox, not its unread conversations', async ({
  page,
  request,
}) => {
  // a second unread message in a conversation: the sidebar counts one conversation, the badge two emails
  const first = (await serverState(request)).emails.find((e) => e.subject === 'Re: build failures #48')
  await request.post('/__test/deliver', { data: { subject: 'Re: build failures #48', inReplyTo: first?.messageId } })
  await login(page)
  const unread = await unreadInbox(request)
  expect(unread).toBeGreaterThan(Number(await page.locator('[data-role=inbox] .count').textContent()))
  await expect.poll(() => badge(page)).toBe(unread)
})

test('reading a message takes one off the badge', async ({ page, request, isMobile }) => {
  await login(page)
  const unread = await unreadInbox(request)
  await expect.poll(() => badge(page)).toBe(unread)
  const row = page.locator('.row.unread').filter({ hasText: 'Re: build failures #48' })
  await (isMobile ? row.tap() : row.click())
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect.poll(() => badge(page)).toBe(unread - 1)
  expect(await unreadInbox(request)).toBe(unread - 1)
})

test('a message delivered while the page is open raises the badge', async ({ page, request }) => {
  await login(page)
  const unread = await unreadInbox(request)
  await expect.poll(async () => (await serverState(request)).pushStreams).toBeGreaterThan(0)
  await request.post('/__test/deliver', { data: { subject: 'Pushed into the badge' } })
  await expect.poll(() => badge(page)).toBe(unread + 1)
})

test('reading everything clears the badge', async ({ page, request }) => {
  await login(page)
  await expect.poll(() => badge(page)).toBeGreaterThan(0)
  await page.keyboard.press('Shift+C')
  await expect.poll(() => unreadInbox(request)).toBe(0)
  await expect.poll(() => badge(page)).toBe(0)
  expect(await page.evaluate(() => sessionStorage.getItem('appBadge'))).toBe('0')
})

test('coming back to the page writes the Inbox count over a number a push left on the icon', async ({
  page,
  request,
}) => {
  await login(page)
  const unread = await unreadInbox(request)
  await expect.poll(() => badge(page)).toBe(unread)
  await page.evaluate(() => {
    sessionStorage.setItem('appBadge', '99')
    let state = 'hidden'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
    state = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect.poll(() => badge(page)).toBe(unread)
})

test('turning the setting off clears the badge and it stays off after a reload; on brings it back', async ({
  page,
  request,
}) => {
  await login(page)
  const unread = await unreadInbox(request)
  await expect.poll(() => badge(page)).toBe(unread)
  await openNotificationSettings(page)
  await expect(page.getByLabel(SETTING)).toBeChecked()
  await page.getByLabel(SETTING).uncheck()
  await expect.poll(() => badge(page)).toBe(0)
  const before = (await calls(page)).length
  await request.post('/__test/deliver', { data: { subject: 'Delivered with the setting off' } })
  await page.reload()
  await expect(page.getByLabel(SETTING)).not.toBeChecked()
  await page.evaluate(() => {
    location.hash = '#/'
  })
  await expect(rows(page).first().locator('.subject')).toHaveText('Delivered with the setting off')
  await expect(page.locator('[data-role=inbox] .count')).toHaveText(String(await unreadInbox(request)))
  expect((await calls(page)).slice(before).filter((c) => c.startsWith('set'))).toEqual([])
  expect(await badge(page)).toBe(0)
  await openNotificationSettings(page)
  await page.getByLabel(SETTING).check()
  await expect.poll(() => badge(page)).toBe(unread + 1)
})

test('signing out clears the badge, and it stays clear after a reload', async ({ page }) => {
  await login(page)
  await expect.poll(() => badge(page)).toBeGreaterThan(0)
  await page.getByRole('button', { name: /^Account alice@example\.com/ }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expect.poll(() => badge(page)).toBe(0)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  expect(await badge(page)).toBe(0)
})

test('a browser without the Badging API gets no setting and no error', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, 'setAppBadge')
    Reflect.deleteProperty(Navigator.prototype, 'clearAppBadge')
    Reflect.deleteProperty(navigator, 'setAppBadge')
    Reflect.deleteProperty(navigator, 'clearAppBadge')
  })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await login(page)
  await page.evaluate(() => {
    location.hash = '#/settings/notifications'
  })
  await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible()
  await expect(page.getByLabel(SETTING)).toHaveCount(0)
  expect(errors).toEqual([])
})
