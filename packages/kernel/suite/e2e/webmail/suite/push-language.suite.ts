import { expect, test } from '@playwright/test'
import { ALICE } from './global-setup.ts'
import { destroyMessages } from './localized.ts'

test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium DevTools delivers the push')

const NB = '\u00a0'

test('the service worker writes its notices in the language the page stored', async ({
  playwright,
  baseURL,
  request,
}) => {
  // The headless shell refuses notification permission; the full Chromium in headless mode grants it.
  const browser = await playwright.chromium.launch({ channel: 'chromium' })
  try {
    const context = await browser.newContext({ baseURL, locale: 'en-US' })
    await context.grantPermissions(['notifications'])
    const page = await context.newPage()
    await page.goto('/webmail/')
    await page.getByLabel('Email address').fill(ALICE.username)
    await page.getByLabel('Password').fill(ALICE.password)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    await page.evaluate(() => navigator.serviceWorker.ready)
    await page.keyboard.press('c')
    const compose = page.getByRole('region', { name: 'Compose' })
    await compose.locator('input[name=to]').fill(ALICE.username)
    await compose.locator('input[name=subject]').fill('Déjeuner vendredi')
    await compose.getByLabel('Message').fill('On essaie le nouvel endroit près de la gare?')
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })

    // the page writes the chosen language where the worker reads it
    await page.goto('/webmail/#/settings/appearance')
    await page.getByLabel('Language').selectOption('fr-CA')
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')

    const cdp = await context.newCDPSession(page)
    const registrations: { registrationId: string; scopeURL: string }[] = []
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => registrations.push(...e.registrations))
    await cdp.send('ServiceWorker.enable')
    await expect.poll(() => registrations.find((r) => r.scopeURL.endsWith('/webmail/'))).toBeTruthy()
    const registrationId = registrations.find((r) => r.scopeURL.endsWith('/webmail/'))?.registrationId as string
    const account = await page.evaluate(
      async () =>
        ((await (await fetch('/.well-known/jmap')).json()) as { primaryAccounts: Record<string, string> })
          .primaryAccounts['urn:ietf:params:jmap:mail'] as string,
    )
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

    await push({ '@type': 'StateChange', changed: { [account]: { EmailDelivery: String(Date.now()) } } })
    await expect
      .poll(async () => (await shown()).find((n) => n.title.endsWith('Déjeuner vendredi')))
      .toMatchObject({ title: expect.stringMatching(new RegExp(`^alice@suite\\.test${NB}: `)) })

    await push({ '@type': 'StateChange', changed: { 'not-an-account-of-alice': { EmailDelivery: '1' } } })
    await expect
      .poll(async () => (await shown()).find((n) => n.tag === 'new-mail'))
      .toEqual({ title: 'Nouveau courriel', body: 'Vous avez de nouveaux messages', tag: 'new-mail' })

    await push({ '@type': 'PushVerification', pushSubscriptionId: 'P1', verificationCode: 'c' })
    await expect
      .poll(async () => (await shown()).find((n) => n.tag === 'push-verified'))
      .toEqual({
        title: 'Les notifications sont activées',
        body: 'Les nouveaux courriels et les rappels du calendrier s’afficheront ici.',
        tag: 'push-verified',
      })
    await page.getByLabel('Langue').selectOption('')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  } finally {
    await browser.close()
    await destroyMessages(request, 'Déjeuner vendredi')
  }
})
