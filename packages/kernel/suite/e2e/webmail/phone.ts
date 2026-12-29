import { devices, expect, type Locator, type Page, type TestInfo } from '@playwright/test'

/** Issue #7: an iPhone in WebKit and a small Android phone in Chromium, portrait. */
export const PHONES = [
  { name: 'iphone', use: { ...devices['iPhone 15'], locale: 'en-US', viewport: { width: 393, height: 852 } } },
  { name: 'android', use: { ...devices['Galaxy S24'], locale: 'en-US' } },
]

/** `PHONE_SHOTS=1` writes the screenshots to test-results/phone-shots; otherwise they go with the run's artifacts. */
const SHOTS = new URL('../test-results/phone-shots/', import.meta.url).pathname

/** WCAG 2.5.5 and Apple's minimum touch target. */
const TAP = 44

/**
 * The screen fits the phone in light and dark: the page itself never scrolls (its panes do), each control whole on
 * screen and big enough to tap, no field under 16px (iOS zooms the page in on focus and leaves it zoomed). Takes a
 * screenshot of each.
 */
export async function fitsPhone(page: Page, info: TestInfo, name: string, controls: readonly Locator[]): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    const { scrollWidth, scrollHeight, width, height, small } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      width: innerWidth,
      height: innerHeight,
      small: [
        ...document.querySelectorAll(
          'input:not([type=checkbox], [type=radio], [type=range], [type=file]), textarea, select, [contenteditable=true]',
        ),
      ]
        .filter((e) => e.checkVisibility() && Number.parseFloat(getComputedStyle(e).fontSize) < 16)
        .map((e) => e.outerHTML.slice(0, 80)),
    }))
    expect(scrollWidth, `${name}: wider than the screen`).toBeLessThanOrEqual(width)
    expect(scrollHeight, `${name}: the page itself scrolls`).toBeLessThanOrEqual(height)
    expect(small, `${name}: fields iOS zooms in on`).toEqual([])
    for (const control of controls) {
      // panes scroll vertically; the control must still fit across
      await control.scrollIntoViewIfNeeded()
      await expect(control).toBeInViewport({ ratio: 1 })
      const box = await control.boundingBox()
      expect(
        Math.min(box?.width ?? 0, box?.height ?? 0),
        `${name}: ${control} is too small to tap`,
      ).toBeGreaterThanOrEqual(TAP)
    }
    const file = `${info.project.name}-${scheme}-${name}.png`
    await page.screenshot({ path: process.env.PHONE_SHOTS ? `${SHOTS}${file}` : info.outputPath(file), scale: 'css' })
  }
}

/**
 * Signs in to a suite server. WebKit sends no Secure cookie over plain http, and the suites run without TLS: the
 * session cookie is carried by hand there. A fetched response arrives whole, so the endless push stream is left out
 * (with `test.use({ serviceWorkers: 'block' })`: page.route sees no request the service worker makes).
 */
export async function suiteLogin(
  page: Page,
  browserName: string,
  user: { username: string; password: string },
  hash = '',
): Promise<void> {
  if (browserName === 'webkit') {
    let session = ''
    await page.route('**/*', async (route) => {
      // only the server's own address gets the hand-made cookie: other names are another route's
      if (new URL(route.request().url()).hostname !== '127.0.0.1') return route.fallback()
      if (route.request().url().includes('/eventsource')) return route.abort()
      const headers = { ...route.request().headers(), cookie: session }
      const response = await route.fetch({ headers })
      session ||= response.headers()['set-cookie']?.split(';')[0] ?? ''
      // A request still in flight when the test ends finds its fetched response disposed with the context.
      return route.fulfill({ response }).catch((error: Error) => {
        if (!error.message.includes('has been disposed')) throw error
      })
    })
  }
  // a `?lang=` hash would show the sign-in page in that language: sign in first, then go there
  const language = hash.startsWith('?')
  await page.goto(`/webmail/${language ? '' : hash}`)
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  if (language) {
    await page.goto(`/webmail/${hash}`)
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  }
}
