import type { Browser, BrowserContext, Page } from '@playwright/test'
import { ALICE, expect, fireIn, login, openReady, test } from './support.ts'

const SPY = `(() => {
  const shown = []
  const original = ServiceWorkerRegistration.prototype.showNotification
  ServiceWorkerRegistration.prototype.showNotification = function (title, options) {
    shown.push({ title, tag: options?.tag })
    return original.call(this, title, options)
  }
  window.__shown = shown
})()`

const notifications = (page: Page) =>
  page.evaluate(async () =>
    (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({
      title: n.title,
      body: n.body,
      tag: n.tag,
      url: (n.data as { url?: string } | null)?.url,
    })),
  )

/** A browser page where the notification permission is `granted` (the full Chromium) or left as the browser has it. */
async function open(
  browser: Browser,
  baseURL: string,
  grant: boolean,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL, locale: 'en-GB', timezoneId: 'America/New_York' })
  if (grant) await context.grantPermissions(['notifications'])
  await context.addInitScript(SPY)
  const page = await context.newPage()
  await openReady(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  return { context, page }
}

test('WM-ALR-007: with notification permission an alert in the open page also shows as a system notification, once', async ({
  playwright,
  baseURL,
}) => {
  // The headless shell refuses notification permission; the full Chromium in headless mode grants it.
  const browser = await playwright.chromium.launch({ channel: 'chromium' })
  try {
    const { context, page } = await open(browser, baseURL as string, true)
    expect(await page.evaluate(() => Notification.permission)).toBe('granted')
    const fired = await fireIn(ALICE, 5, { title: 'ALR-007 notice' })
    const tag = `alert-${fired.id}-a1`
    await expect(page.locator('.cal-alert', { hasText: 'ALR-007 notice' })).toBeVisible({ timeout: 30_000 })
    await expect
      .poll(async () => (await notifications(page)).find((n) => n.tag === tag), { timeout: 30_000 })
      .toBeTruthy()
    const note = (await notifications(page)).find((n) => n.tag === tag)
    expect(note?.title).toBe('ALR-007 notice')
    expect(note?.body).toMatch(/^[A-Z][a-z]{2},? \d{1,2} [A-Z][a-z]{2},? \d{1,2}:\d{2}$/)
    expect(note?.url).toMatch(/\/webmail\/#\/calendar\/day\/\d{4}-\d{2}-\d{2}$/)
    await expect(page.getByRole('alert', { name: 'Calendar alerts' })).toContainText('ALR-007 notice')
    // dismissing the page's entry does not show the notification again
    await page.locator('.cal-alert', { hasText: 'ALR-007 notice' }).getByRole('button', { name: 'Dismiss' }).click()
    const calls = (await page.evaluate(() => (window as unknown as { __shown: { tag: string }[] }).__shown)).filter(
      (s) => s.tag === tag,
    )
    expect(calls).toHaveLength(1)
    await context.close()
  } finally {
    await browser.close()
  }
})

test('WM-ALR-008: without notification permission only the page list shows', async ({ playwright, baseURL }) => {
  for (const channel of ['chromium', undefined] as const) {
    // the full Chromium leaves the permission at "default"; the headless shell at "denied"
    const browser = await playwright.chromium.launch(channel ? { channel } : {})
    try {
      const { context, page } = await open(browser, baseURL as string, false)
      expect(await page.evaluate(() => Notification.permission)).not.toBe('granted')
      const fired = await fireIn(ALICE, 5, { title: `ALR-008 quiet ${channel ?? 'shell'}` })
      await expect(page.getByRole('alert', { name: 'Calendar alerts' })).toContainText(`ALR-008 quiet`, {
        timeout: 30_000,
      })
      expect(await page.evaluate(() => (window as unknown as { __shown: unknown[] }).__shown)).toEqual([])
      expect((await notifications(page)).filter((n) => n.tag === `alert-${fired.id}-a1`)).toEqual([])
      await context.close()
    } finally {
      await browser.close()
    }
  }
})

test('WM-ALR-009: the page follows an open-notice message from the worker (what a tap on a notification sends)', async ({
  page,
}) => {
  await login(page, '#/calendar/week/2031-01-06', ALICE)
  await page.evaluate(() => navigator.serviceWorker.ready)
  const app = new URL('./', page.url()).href
  await page.evaluate(
    (url) => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'open-notice', url } })),
    `${app}#/calendar/day/2031-02-03`,
  )
  await expect(page).toHaveURL(/#\/calendar\/day\/2031-02-03$/)
  await expect(page.locator('.cal-title')).toContainText('3')
  // a url outside the app is ignored
  await page.evaluate(() =>
    navigator.serviceWorker.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'open-notice', url: 'https://example.org/#/calendar/day/2031-03-03' },
      }),
    ),
  )
  await expect(page).toHaveURL(/#\/calendar\/day\/2031-02-03$/)
})
