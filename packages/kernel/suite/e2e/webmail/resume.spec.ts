import { expect, type Page, test } from '@playwright/test'
import { login, reset, rows, serverState } from './support.ts'

// WebKit sends a controlled page's requests through the service worker, where page.route never sees them
test.use({ serviceWorkers: 'block' })
test.beforeEach(async ({ request }) => reset(request))

/** Safari leaving the page and coming back: hidden, into the back-forward cache when `persisted`, shown again. */
async function leaveAndReturn(page: Page, persisted: boolean): Promise<void> {
  await page.evaluate((persisted) => {
    let state = 'hidden'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted }))
    state = 'visible'
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted }))
    document.dispatchEvent(new Event('visibilitychange'))
  }, persisted)
}

/** Holds the first request matching `path` unanswered: a request lost when the page froze. */
async function loseFirst(page: Page, path: string): Promise<void> {
  let lost = false
  await page.route(
    (url) => url.pathname === path,
    (route) => {
      if (lost) return route.continue()
      lost = true
    },
  )
}

test('a start whose request was lost recovers when the page is shown again', async ({ page }) => {
  await loseFirst(page, '/auth/session')
  await page.goto('/webmail/')
  await expect(page.locator('.boot')).toHaveText('Loading…')
  await leaveAndReturn(page, false)
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
})

test('a start whose request was lost retries by itself', async ({ page }) => {
  await page.clock.install()
  await loseFirst(page, '/auth/session')
  await page.goto('/webmail/')
  await expect(page.locator('.boot')).toHaveText('Loading…')
  await page.clock.fastForward('00:16')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
})

for (const persisted of [true, false]) {
  test(`a dead push stream reconnects and refetches on return (${persisted ? 'back-forward cache' : 'tab switch'})`, async ({
    page,
    request,
  }) => {
    await page.clock.install()
    await loseFirst(page, '/jmap/eventsource')
    await login(page)
    await request.post('/__test/deliver', { data: { subject: 'Delivered while away' } })
    // a tab switch counts as a return once the stream has missed a ping
    if (!persisted) await page.clock.fastForward('00:40')
    await leaveAndReturn(page, persisted)
    await expect(rows(page).first().locator('.subject')).toHaveText('Delivered while away')
    expect((await serverState(request)).pushStreams).toBe(1)
  })
}
