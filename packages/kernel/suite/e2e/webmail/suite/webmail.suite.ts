import { expect, test } from '@playwright/test'
import { SIGN_IN_HINT } from '../../../src/auth/web/sign-in-hint.ts'
import { answerText } from '../dialog.ts'
import { ALICE } from './global-setup.ts'

const rows = (page: import('@playwright/test').Page) => page.locator('.row:not(.placeholder)')

test.describe.configure({ mode: 'serial' })

async function login(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

test('sign in through /auth and list the seeded inbox', async ({ page }) => {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill('wrong')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText(`Wrong username or password. ${SIGN_IN_HINT}`)
  await login(page)
  await expect(rows(page).first().locator('.subject')).toHaveText('Suite message 29')
  // other specs read some of the seeded mail first: the count must match the unread rows on screen
  const unread = await page.locator('.row.unread').count()
  expect(unread).toBeGreaterThan(0)
  await expect(page.locator('[data-role=inbox] .count')).toHaveText(String(unread))
})

test('read a message: marked read, hostile HTML neutralised', async ({ page }) => {
  await login(page)
  await rows(page).filter({ hasText: 'Suite message 29' }).click()
  await expect(page.locator('.plain-body')).toContainText('Body of suite message 29')
  await expect(page.locator('[data-role=inbox] .count')).toHaveText('4')
  await page.getByLabel('Search mail').fill('subject:"Hostile HTML"')
  await expect(rows(page)).toHaveCount(1)
  await rows(page).first().click()
  const body = page.frameLocator('.html-body iframe')
  await expect(body.locator('a')).toHaveAttribute('rel', 'noopener noreferrer')
  expect(await body.locator('script').count()).toBe(0)
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined()
  // signed by JMAP, served by the webmail's proxy, which cannot resolve the tracker
  const proxied = page.waitForResponse((r) => r.url().includes('/webmail/image/'))
  await page.getByRole('button', { name: 'Load images' }).click()
  await expect(body.locator('img')).toHaveAttribute('src', /^\/webmail\/image\/[\w-]+\/[\w-]+$/)
  expect((await proxied).status()).toBe(502)
})

test('flag, archive with undo, and the change survives a reload', async ({ page }) => {
  await login(page)
  const target = rows(page).filter({ hasText: 'Suite message 28' })
  await target.click()
  await page.keyboard.press('s')
  await expect(page.locator('.message.expanded').getByRole('button', { name: 'Flag', pressed: true })).toBeVisible()
  await page.keyboard.press('e')
  await expect(page.getByRole('status')).toContainText('Archived')
  await expect(rows(page).filter({ hasText: 'Suite message 28' })).toHaveCount(0)
  await page.keyboard.press('z')
  await expect(page.getByRole('status')).toContainText('Undone')
  await expect(rows(page).filter({ hasText: 'Suite message 28' })).toHaveCount(1)
  // the archive moved the reading view on to the next conversation; back to the list
  await page.keyboard.press('u')
  await rows(page).filter({ hasText: 'Suite message 28' }).click()
  await page.keyboard.press('e')
  await expect(rows(page).filter({ hasText: 'Suite message 28' })).toHaveCount(0)
  // The session cookie survives the reload: no sign-in form.
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(rows(page).filter({ hasText: 'Suite message 28' })).toHaveCount(0)
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(rows(page).filter({ hasText: 'Suite message 28' }).locator('.flag')).toBeVisible()
})

test('compose and send: the message lands in Sent', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill('bob@suite.test')
  await compose.locator('input[name=subject]').fill('From the suite webmail')
  await compose.getByLabel('Message').fill('Sent through JMAP submission.')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose).toHaveCount(0)
  await expect(page.locator('.pending-send')).toContainText(/Sending in \d+s/)
  await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  await page.keyboard.press('g')
  await page.keyboard.press('s')
  await expect(rows(page).first().locator('.subject')).toHaveText('From the suite webmail')
})

test('undo send cancels the server-held message and returns the draft, as it was, to Drafts', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill('bob@suite.test')
  await compose.getByRole('button', { name: 'Cc/Bcc' }).click()
  await compose.getByRole('combobox', { name: 'Cc', exact: true }).fill('carol@suite.test')
  await compose.locator('input[name=subject]').fill('Never mind')
  await compose.getByLabel('Message').fill('Undo me.')
  await compose
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello notes') })
  await expect(compose.locator('.att-name')).toHaveText('notes.txt')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose).toHaveCount(0)
  await page.locator('.pending-send').getByRole('button', { name: 'Undo' }).click()
  await expect(compose.locator('input[name=subject]')).toHaveValue('Never mind')
  await expect(compose.getByRole('combobox', { name: 'Cc', exact: true })).toHaveValue('carol@suite.test')
  await expect(compose.getByLabel('Message')).toHaveValue('Undo me.')
  await expect(compose.locator('.att-name')).toHaveText('notes.txt')
  await expect(compose.getByLabel('Message')).toBeFocused()
  await compose.getByRole('button', { name: 'Close' }).click()
  await expect(compose).toHaveCount(0)
  await page.keyboard.press('g')
  await page.keyboard.press('s')
  await expect(page.locator('.folder.current[data-role=sent]')).toBeAttached()
  await expect(rows(page).filter({ hasText: 'Never mind' })).toHaveCount(0)
  await page.keyboard.press('g')
  await page.keyboard.press('d')
  await rows(page).filter({ hasText: 'Never mind' }).click()
  await expect(compose.locator('.att-name')).toHaveText('notes.txt')
  await compose.getByRole('button', { name: 'Discard' }).click()
})

test('sends overlap: a second message goes while the first is still held; both arrive', async ({ page }) => {
  await login(page)
  for (const subject of ['Overlap one', 'Overlap two']) {
    await page.keyboard.press('c')
    const compose = page.getByRole('region', { name: 'Compose' })
    await compose.locator('input[name=to]').fill('bob@suite.test')
    await compose.locator('input[name=subject]').fill(subject)
    await compose.getByLabel('Message').fill(subject)
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(compose).toHaveCount(0)
  }
  await expect(page.locator('.pending-send')).toHaveCount(2)
  await expect(page.locator('.pending-send').getByText('Message sent')).toHaveCount(2, { timeout: 30_000 })
  await page.keyboard.press('g')
  await page.keyboard.press('s')
  await expect(rows(page).filter({ hasText: 'Overlap' })).toHaveCount(2)
})

test('send later: scheduled on the server, listed, and cancelled back to Drafts', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill('bob@suite.test')
  await compose.locator('input[name=subject]').fill('For tomorrow')
  await compose.getByLabel('Message').fill('See you then.')
  await compose.getByRole('button', { name: 'Send later' }).click()
  await page.getByRole('menuitem', { name: /Tomorrow morning/ }).click()
  await expect(page.getByRole('status')).toContainText('Scheduled for')
  await page.getByRole('button', { name: 'Scheduled' }).click()
  const item = page.locator('.scheduled-list li', { hasText: 'For tomorrow' })
  await expect(item).toContainText('bob@suite.test')
  await item.getByRole('button', { name: 'Cancel and edit' }).click()
  await expect(page.getByRole('status')).toContainText('the message is in Drafts')
  await expect(page.locator('.scheduled-list li', { hasText: 'For tomorrow' })).toHaveCount(0)
  await page.locator('[data-role=drafts] .folder-link').click()
  await expect(rows(page).filter({ hasText: 'For tomorrow' })).toHaveCount(1)
})

test('the message reaches bob through the queue and local delivery', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage()
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill('bob@suite.test')
  await page.getByLabel('Password').fill('bob-dev-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(rows(page).filter({ hasText: 'From the suite webmail' })).toHaveCount(1, { timeout: 30_000 })
  await rows(page).filter({ hasText: 'From the suite webmail' }).click()
  await expect(page.locator('.plain-body')).toContainText('Sent through JMAP submission.')
})

test('reply quotes the original and threads with it', async ({ page }) => {
  await login(page)
  await rows(page).filter({ hasText: 'Suite message 26' }).click()
  await expect(page.locator('.plain-body')).toContainText('Body of suite message 26')
  await page.keyboard.press('r')
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.locator('input[name=subject]')).toHaveValue('Re: Suite message 26')
  await expect(compose.locator('input[name=to]')).toHaveValue(
    /<(bob@suite\.test|carol@example\.org|dave@example\.net)>/,
  )
  await expect(compose.getByLabel('Message')).toHaveValue(/wrote:\n> Body of suite message 26/)
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  await page.keyboard.press('g')
  await page.keyboard.press('s')
  await expect(rows(page).first().locator('.subject')).toHaveText('Re: Suite message 26')
  // The reply joined the original's thread (RFC 8621 threadId via References).
  await page.getByLabel('Search mail').fill('in:all subject:"Suite message 26"')
  await expect(page).toHaveURL(/Suite%20message%2026/)
  await expect(rows(page)).toHaveCount(1)
  await expect(rows(page).first().locator('.thread-count')).toHaveText('2')
})

test('installable app: manifest, service worker, offline start, notification opt-in', async ({ page, context }) => {
  await login(page)
  const manifest = await page.evaluate(async () => {
    const href = (document.querySelector('link[rel=manifest]') as HTMLLinkElement).href
    return (await (await fetch(href)).json()) as { name: string; display: string; icons: unknown[] }
  })
  expect(manifest.name).toBe('Haraka Webmail')
  expect(manifest.display).toBe('standalone')
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/\/webmail\/sw\.js$/)
  // Offline, the shell still starts from the cache (JMAP calls fail, so the app shows its error state).
  await context.setOffline(true)
  await page.reload()
  await expect(page.locator('#app')).not.toBeEmpty()
  await expect(page.locator('#app')).toContainText('could not start')
  await context.setOffline(false)
  await page.goto('/webmail/#/settings/notifications')
  await page.reload()
  await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeVisible()
})

test('a push names the new message; a second push for it adds none; an unreadable account gets the generic text; a calendar alert push replaces its tag', async ({
  playwright,
  baseURL,
}) => {
  // The headless shell refuses notification permission; the full Chromium in headless mode grants it.
  const browser = await playwright.chromium.launch({ channel: 'chromium' })
  try {
    const context = await browser.newContext({ baseURL })
    await context.grantPermissions(['notifications'])
    const page = await context.newPage()
    await login(page)
    await page.evaluate(() => navigator.serviceWorker.ready)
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

    await page.keyboard.press('c')
    const compose = page.getByRole('region', { name: 'Compose' })
    await compose.locator('input[name=to]').fill(ALICE.username)
    await compose.locator('input[name=subject]').fill('Lunch on Friday?')
    await compose.getByLabel('Message').fill('Shall we try the new place by the station?')
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
    await expect(rows(page).filter({ hasText: 'Lunch on Friday?' })).toHaveCount(1, { timeout: 30_000 })

    const push = (accountId = account) =>
      cdp.send('ServiceWorker.deliverPushMessage', {
        origin: new URL(page.url()).origin,
        registrationId,
        data: JSON.stringify({
          '@type': 'StateChange',
          changed: { [accountId]: { EmailDelivery: String(Date.now()) } },
        }),
      })
    const shown = () =>
      page.evaluate(async () =>
        (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({
          title: n.title,
          body: n.body,
          tag: n.tag,
          url: (n.data as { url?: string } | null)?.url,
          timestamp: (n as Notification & { timestamp: number }).timestamp,
        })),
      )
    await push()
    await expect
      .poll(async () => (await shown()).find((n) => n.title.endsWith(': Lunch on Friday?')))
      .toMatchObject({
        title: expect.stringMatching(/^alice/i),
        body: 'Shall we try the new place by the station?',
        url: expect.stringMatching(/\/webmail\/#\/mailbox\/[^/]+\/thread\/[^/]+$/),
      })
    const [first] = await shown()
    // the second push of a burst whose mail the first lookup already saw: a notice shown and closed at once
    await push()
    await push('not-an-account-of-alice')
    await expect
      .poll(async () => (await shown()).find((n) => n.tag === 'new-mail'))
      .toMatchObject({
        title: 'New mail',
        body: 'You have new messages',
      })
    // the worker handles pushes in turn, so the second push is done
    expect((await shown()).filter((n) => n.tag !== 'new-mail')).toEqual([first])

    // a calendar alert carries its notification; a second push under the tag replaces the first
    const alert = (body: string) =>
      cdp.send('ServiceWorker.deliverPushMessage', {
        origin: new URL(page.url()).origin,
        registrationId,
        data: JSON.stringify({
          '@type': 'CalendarAlert',
          title: 'Standup',
          body,
          tag: 'alert-E1-a1',
          url: '#/calendar/day/2030-01-01',
        }),
      })
    const alerts = async () => (await shown()).filter((n) => n.tag === 'alert-E1-a1')
    await alert('Starts in 10 minutes (3:30 PM America/Toronto)')
    await expect.poll(alerts).toMatchObject([
      {
        title: 'Standup',
        body: 'Starts in 10 minutes (3:30 PM America/Toronto)',
        url: expect.stringMatching(/\/webmail\/#\/calendar\/day\/2030-01-01$/),
      },
    ])
    await alert('Starts now (3:30 PM America/Toronto)')
    await expect.poll(async () => (await alerts()).map((n) => n.body)).toEqual(['Starts now (3:30 PM America/Toronto)'])
  } finally {
    await browser.close()
  }
})

test('attachment previews: an image thumbnail opens larger', async ({ page }) => {
  await login(page)
  await page.getByLabel('Search mail').fill('subject:"With a picture"')
  await expect(page).toHaveURL(/With%20a%20picture/)
  await expect(rows(page)).toHaveCount(1)
  await rows(page).first().click()
  const thumb = page.getByRole('button', { name: 'Preview dot.png' })
  await expect(thumb).toBeVisible()
  expect(await thumb.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
  await thumb.click()
  await expect(page.getByRole('dialog', { name: 'dot.png' })).toBeVisible()
})

test('folders and search operators against the real query engine', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: 'New folder' }).click()
  await answerText(page, 'Projects', 'Create')
  await expect(page.locator('[data-mailbox=Projects]')).toBeVisible()
  await rows(page).filter({ hasText: 'Suite message 27' }).dragTo(page.locator('[data-mailbox=Projects]'))
  await expect(page.getByRole('status')).toContainText('to Projects')
  await page.getByLabel('Search mail').fill('from:carol')
  await expect(page).toHaveURL(/from%3Acarol/)
  await expect(rows(page).first().locator('.from')).toHaveText('Carol Danvers')
  for (const f of await rows(page).locator('.from').allTextContents()) expect(f).toBe('Carol Danvers')
  await page.getByLabel('Search mail').fill('in:projects')
  await expect(rows(page)).toHaveCount(1)
})
