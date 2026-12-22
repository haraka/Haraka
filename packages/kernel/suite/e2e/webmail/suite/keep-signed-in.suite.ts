import { expect, type Page, test } from '@playwright/test'
import { ALICE } from './global-setup.ts'

/** Imported by a computed path, as in global-setup.ts. */
const suiteServer = '../../../test/webmail/support/suite-server.ts'

type SuiteServer = { base: string; stop(): Promise<void> }

const KEEP = 'Keep me signed in on this device'
const DAY = 86_400

// The webmail over TLS: a Secure __Host- cookie is stored by every browser only on https (WebKit refuses it on
// plain http), so the cookie lifetime is checked by the browsers themselves here. Playwright keeps session cookies
// until its context closes; `browserRestart` drops them as a browser does on quit.
test.use({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })

let suite: SuiteServer
let removeKeys: (() => Promise<void>) | undefined
test.beforeAll(async () => {
  const { startSuiteServer, loopbackTls } = (await import(suiteServer)) as {
    startSuiteServer: (files: Record<string, string>) => Promise<SuiteServer>
    loopbackTls: () => Promise<{ files: Record<string, string>; remove(): Promise<void> }>
  }
  const tls = await loopbackTls()
  removeKeys = tls.remove
  suite = await startSuiteServer(tls.files)
})
test.afterAll(async () => {
  await suite?.stop()
  await removeKeys?.()
})

const webmail = () => `${suite.base}/webmail/`

async function signIn(page: Page, keep: boolean): Promise<void> {
  await page.goto(webmail())
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  const box = page.getByLabel(KEEP)
  await expect(box).toBeChecked()
  if (!keep) await box.uncheck()
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

/** What a browser keeps across quitting and starting again: the cookies that have an expiry. */
async function browserRestart(page: Page) {
  const state = await page.context().storageState()
  const now = Date.now() / 1000
  return { ...state, cookies: state.cookies.filter((c) => c.expires > now) }
}

async function reopen(page: Page, state: Awaited<ReturnType<typeof browserRestart>>) {
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = test.info().project.use
  const browser = page.context().browser()
  if (!browser) throw new Error('no browser')
  const context = await browser.newContext({
    storageState: state,
    ignoreHTTPSErrors: true,
    serviceWorkers: 'block',
    ...(viewport ? { viewport } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(deviceScaleFactor ? { deviceScaleFactor } : {}),
    ...(isMobile ? { isMobile } : {}),
    ...(hasTouch ? { hasTouch } : {}),
  })
  return { context, page: await context.newPage() }
}

test('the box is ticked by default and tapping its label toggles it', async ({ page }) => {
  await page.goto(webmail())
  const box = page.getByLabel(KEEP)
  await expect(box).toBeChecked()
  const label = page.getByText(KEEP)
  const tap = test.info().project.use.hasTouch
  await (tap ? label.tap() : label.click())
  await expect(box).not.toBeChecked()
  await (tap ? label.tap() : label.click())
  await expect(box).toBeChecked()
})

test('keep me signed in: the cookie lasts 180 days and the user is still signed in after the browser restarts', async ({
  page,
}) => {
  await signIn(page, true)
  const state = await browserRestart(page)
  const cookie = state.cookies.find((c) => c.name === '__Host-haraka_session')
  expect(cookie, 'a persistent session cookie').toBeDefined()
  expect(cookie?.expires).toBeGreaterThan(Date.now() / 1000 + 179 * DAY)
  expect(cookie?.expires).toBeLessThan(Date.now() / 1000 + 181 * DAY)
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/' })

  const reopened = await reopen(page, state)
  await reopened.page.goto(webmail())
  await expect(reopened.page.locator('.app[data-status=ready]')).toBeAttached()
  await reopened.context.close()
})

test('box unticked: the cookie ends with the browser and the user is signed out after a restart', async ({ page }) => {
  await signIn(page, false)
  const all = await page.context().storageState()
  const cookie = all.cookies.find((c) => c.name === '__Host-haraka_session')
  expect(cookie?.expires, 'a session cookie').toBe(-1)

  const reopened = await reopen(page, await browserRestart(page))
  await reopened.page.goto(webmail())
  await expect(reopened.page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expect(reopened.page.locator('.app[data-status=ready]')).toHaveCount(0)
  await reopened.context.close()
})

test('opened from a link on another site, a remembered session stays signed in', async ({ page }) => {
  await signIn(page, true)
  const reopened = await reopen(page, await browserRestart(page))
  const from = reopened.page
  const documentCookies: (string | undefined)[] = []
  from.on('request', async (r) => {
    if (r.isNavigationRequest() && r.url().startsWith(suite.base)) documentCookies.push((await r.allHeaders()).cookie)
  })
  // typed in the address bar: the browser sends the cookie with the document request
  await from.goto(webmail())
  await expect(from.locator('.app[data-status=ready]')).toBeAttached()
  expect(documentCookies[0]).toContain('__Host-haraka_session=')

  await from.route('https://elsewhere.example/', (route) =>
    route.fulfill({ contentType: 'text/html', body: `<a href="${webmail()}">Open the webmail</a>` }),
  )
  await from.goto('https://elsewhere.example/')
  await from.getByRole('link', { name: 'Open the webmail' }).click()
  await expect(from.locator('.app[data-status=ready]')).toBeAttached()
  // SameSite=Strict withholds the cookie from the document request of a cross-site navigation: that request gets the
  // public app shell, and the shell's own API calls are same-site and carry the cookie
  expect(documentCookies[1]).toBeUndefined()
  await reopened.context.close()
})
