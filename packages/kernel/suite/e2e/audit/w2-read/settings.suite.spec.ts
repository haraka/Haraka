import { suiteTest as test, expect } from './fixtures.ts'
import { ALICE, accountId, jmap, loginSuite } from './suite.ts'

const base = () => process.env.W2_SUITE_URL as string

test.describe.configure({ mode: 'serial' })
test.skip(({ browserName }) => browserName !== 'chromium', 'two contexts and the CDP push need Chromium')

async function resetSettings(): Promise<void> {
  const id = await accountId(base(), ALICE)
  await jmap(base(), ALICE, [
    ['WebmailSettings/set', { accountId: id, update: { singleton: { remoteImages: 'ask', language: '' } } }, 's'],
  ])
}

test.beforeEach(resetSettings)
test.afterAll(resetSettings)

test('WM-IMG-012: a change on one device reaches the Remote images tab already open on another', async ({
  page,
  browser,
  baseURL,
}) => {
  await loginSuite(page, 'chromium')
  await page.goto('/webmail/#/settings/images')
  await expect(page.getByRole('radio', { name: 'Ask', exact: true })).toBeChecked()
  const other = await browser.newContext({ baseURL: baseURL as string, locale: 'en-US' })
  try {
    const second = await other.newPage()
    await loginSuite(second, 'chromium')
    await second.goto('/webmail/#/settings/images')
    await expect(second.getByRole('radio', { name: 'Ask', exact: true })).toBeChecked()
    await second.getByRole('radio', { name: 'Always', exact: true }).check()
    await expect(page.getByRole('radio', { name: 'Always', exact: true })).toBeChecked()
    await expect(page.getByRole('radio', { name: 'Ask', exact: true })).not.toBeChecked()
  } finally {
    await other.close()
  }
})

test('WM-APR-017: the service worker writes its notices in the language chosen in Settings, and in English after Automatic', async ({
  playwright,
  baseURL,
}) => {
  // The headless shell refuses notification permission; the full Chromium in headless mode grants it.
  const browser = await playwright.chromium.launch({ channel: 'chromium' })
  try {
    const context = await browser.newContext({ baseURL, locale: 'en-US' })
    await context.grantPermissions(['notifications'])
    const page = await context.newPage()
    await loginSuite(page, 'chromium')
    await page.evaluate(() => navigator.serviceWorker.ready)
    await page.goto('/webmail/#/settings/appearance')
    const cdp = await context.newCDPSession(page)
    const registrations: { registrationId: string; scopeURL: string }[] = []
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => registrations.push(...e.registrations))
    await cdp.send('ServiceWorker.enable')
    await expect.poll(() => registrations.find((r) => r.scopeURL.endsWith('/webmail/'))).toBeTruthy()
    const registrationId = registrations.find((r) => r.scopeURL.endsWith('/webmail/'))?.registrationId as string
    const push = (payload: unknown) =>
      cdp.send('ServiceWorker.deliverPushMessage', {
        origin: new URL(page.url()).origin,
        registrationId,
        data: JSON.stringify(payload),
      })
    const shown = () =>
      page.evaluate(async () =>
        (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({
          title: n.title,
          body: n.body,
          tag: n.tag,
        })),
      )
    const generic = { '@type': 'StateChange', changed: { 'not-an-account-of-alice': { EmailDelivery: '1' } } }
    const verified = { '@type': 'PushVerification', pushSubscriptionId: 'P1', verificationCode: 'c' }

    await page.getByLabel('Language').selectOption('fr-CA')
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    // a push the worker is not yet awake for can be lost: the same notice under the same tag replaces itself
    const notice = (payload: unknown, tag: string) => async () => {
      await push(payload)
      return (await shown()).find((n) => n.tag === tag)
    }
    await expect
      .poll(notice(generic, 'new-mail'), { intervals: [1000] })
      .toEqual({ title: 'Nouveau courriel', body: 'Vous avez de nouveaux messages', tag: 'new-mail' })
    await expect
      .poll(async () => (await notice(verified, 'push-verified')())?.title, { intervals: [1000] })
      .toBe('Les notifications sont activées')

    await page.getByLabel('Langue').selectOption('')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect
      .poll(notice(generic, 'new-mail'), { intervals: [1000] })
      .toEqual({ title: 'New mail', body: 'You have new messages', tag: 'new-mail' })
    await expect
      .poll(async () => (await notice(verified, 'push-verified')())?.title, { intervals: [1000] })
      .toBe('Notifications are on')
  } finally {
    await browser.close()
  }
})
