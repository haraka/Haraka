import type { BrowserContext, Page } from '@playwright/test'
import {
  expect,
  type Json,
  jmap,
  newUser,
  PushService,
  signIn,
  shot,
  stubPushManager,
  subscriptions,
  test,
  turnOn,
  workerOf,
} from './support.ts'

test.describe.configure({ mode: 'serial' })

let service: PushService
test.beforeAll(async () => {
  service = await PushService.start()
})
test.afterAll(async () => {
  await service.close()
})

const ON = 'Notifications are on'
// the probe page of the closed-page tests has no icon
test.use({ expectedErrors: [/status of 404/] })

test('WM-NTF-001: the Notifications tab offers the button, the intro and the badge setting', async ({ page }) => {
  await signIn(page, await newUser('ntf'), '#/settings/notifications')
  const card = page.locator('.card', { has: page.getByRole('heading', { name: 'Notifications' }) })
  await expect(card.getByRole('heading', { name: 'Notifications' })).toBeVisible()
  await expect(
    card.getByText(
      "Get a notification when new mail arrives or a calendar alert goes off, even when the webmail is closed. Selecting it opens the message or the event's day.",
    ),
  ).toBeVisible()
  await expect(card.getByRole('button', { name: 'Turn on notifications' })).toBeEnabled()
  await expect(card.locator('[aria-live=polite]')).toHaveText('')
  // where the Badging API exists
  const badging = await page.evaluate(() => 'setAppBadge' in navigator)
  await expect(card.getByLabel('Show unread count on the app icon')).toHaveCount(badging ? 1 : 0)
})

test('WM-NTF-006: turning notifications on subscribes, registers with the server and finishes the verification', async ({
  page,
  context,
}) => {
  const user = await newUser('ntf')
  const keys = service.subscription('enable')
  await context.grantPermissions(['notifications'])
  await stubPushManager(page, keys)
  await signIn(page, user, '#/settings/notifications')
  const worker = await workerOf(page)
  const status = page.locator('[aria-live=polite]').first()
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(status).toHaveText('Waiting for the server to confirm…')

  // the subscription the server holds: this device, EmailDelivery and CalendarAlert, not yet verified
  const device = await page.evaluate(() => localStorage.getItem('webmail.device'))
  const [before] = await jmap(user, [['PushSubscription/get', { ids: null }, 'p']])
  expect(before?.list).toHaveLength(1)
  expect(before?.list[0]).toMatchObject({
    deviceClientId: device,
    types: ['EmailDelivery', 'CalendarAlert'],
    verificationCode: null,
  })
  // the page asked the push service for a key: the server's VAPID public key
  const asked = await page.evaluate(() => JSON.parse(localStorage.getItem('stub.pushKey') ?? '[]') as number[])
  const session = await page.evaluate(
    async () =>
      (await (await fetch('/.well-known/jmap')).json()) as {
        capabilities: Record<string, { applicationServerKey?: string }>
      },
  )
  expect(Buffer.from(asked).toString('base64url')).toBe(
    session.capabilities['urn:ietf:params:jmap:webpush-vapid']?.applicationServerKey,
  )

  // the server pushes the verification to the endpoint; the push service passes it to the worker
  await expect.poll(() => service.messages(keys).find((m) => m['@type'] === 'PushVerification')).toBeTruthy()
  const verification = service.messages(keys).find((m) => m['@type'] === 'PushVerification')
  expect(verification?.pushSubscriptionId).toBe(before?.list[0].id)
  await worker.push(verification)
  await expect(status).toHaveText(ON)
  await expect
    .poll(async () => (await jmap(user, [['PushSubscription/get', { ids: null }, 'p']]))[0]?.list[0].verificationCode)
    .toBe(verification?.verificationCode)
  await expect
    .poll(async () => (await worker.shown()).find((n) => n.tag === 'push-verified'))
    .toMatchObject({
      title: ON,
      body: 'New mail and calendar alerts will appear here.',
    })
})

test('WM-NTF-007: refusing the permission prompt shows "blocked" and makes no subscription', async ({ page }) => {
  // the full Chromium in headless mode answers a permission prompt with "no"
  const user = await newUser('ntf')
  const keys = service.subscription('refused')
  await stubPushManager(page, keys)
  await signIn(page, user, '#/settings/notifications')
  expect(await page.evaluate(() => Notification.permission)).toBe('default')
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(page.locator('[aria-live=polite]').first()).toHaveText('Notifications are blocked in this browser')
  expect(await page.evaluate(() => localStorage.getItem('stub.push'))).toBeNull()
  expect(await subscriptions(user)).toEqual([])
})

test('WM-NTF-008: a browser that already blocks notifications shows "blocked" and a disabled button', async ({
  page,
  browser,
  baseURL,
}) => {
  // the site's notification permission set to "block", as a person does in the browser's site settings
  const cdp = await browser.newBrowserCDPSession()
  const page0 = await page.context().newCDPSession(page)
  const { targetInfo } = (await page0.send('Target.getTargetInfo')) as { targetInfo: { browserContextId: string } }
  await cdp.send('Browser.setPermission', {
    permission: { name: 'notifications' },
    setting: 'denied',
    origin: new URL(baseURL as string).origin,
    browserContextId: targetInfo.browserContextId,
  })
  await signIn(page, await newUser('ntf'), '#/settings/notifications')
  expect(await page.evaluate(() => Notification.permission)).toBe('denied')
  await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeDisabled()
  await expect(page.locator('[aria-live=polite]').first()).toHaveText('Notifications are blocked in this browser')
})

test('WM-NTF-009: a push service error and a server refusal show their text and leave the button usable', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['notifications'])
  const user = await newUser('ntf')
  const status = page.locator('[aria-live=polite]').first()
  const button = page.getByRole('button', { name: 'Turn on notifications' })

  // the push service refuses the subscription
  await stubPushManager(page, service.subscription('failing'), 'Registration failed - push service error')
  await signIn(page, user, '#/settings/notifications')
  await button.click()
  await expect(status).toHaveText('Registration failed - push service error')
  await expect(button).toBeEnabled()
  expect(await subscriptions(user)).toEqual([])

  // the server refuses PushSubscription/set
  const other = await context.newPage()
  await stubPushManager(other, service.subscription('refused-by-server'))
  await other.route('**/jmap/api', async (route) => {
    const body = route.request().postData() ?? ''
    if (!body.includes('PushSubscription/set')) return route.fallback()
    const calls = JSON.parse(body).methodCalls as [string, unknown, string][]
    await route.fulfill({
      json: {
        methodResponses: calls.map(([, , id]) => [
          'error',
          { type: 'serverFail', description: 'The push store is down' },
          id,
        ]),
        sessionState: 's',
      },
    })
  })
  await other.goto('/webmail/#/settings/notifications')
  await expect(other.locator('.app[data-status=ready]')).toBeAttached()
  await other.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(other.locator('[aria-live=polite]').first()).toContainText('The push store is down')
  await expect(other.getByRole('button', { name: 'Turn on notifications' })).toBeEnabled()
})

test('WM-NTF-010: after a reload the tab says "on" at once', async ({ page, context }) => {
  await context.grantPermissions(['notifications'])
  const keys = service.subscription('reload')
  await stubPushManager(page, keys)
  await signIn(page, await newUser('ntf'), '#/settings/notifications')
  await turnOn(page, service, keys, await workerOf(page))
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(page.locator('[aria-live=polite]').first()).toHaveText('Notifications are on')
})

test('WM-NTF-011: a verification that arrives while the page is closed is finished when the page opens', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['notifications'])
  const user = await newUser('ntf')
  const keys = service.subscription('closed')
  await stubPushManager(page, keys)
  await signIn(page, user, '#/settings/notifications')
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(page.locator('[aria-live=polite]').first()).toHaveText('Waiting for the server to confirm…')
  await expect.poll(() => service.messages(keys).find((m) => m['@type'] === 'PushVerification')).toBeTruthy()
  const verification = service.messages(keys).find((m) => m['@type'] === 'PushVerification')

  // a page of this origin outside the app keeps the browser's DevTools session while the app is closed
  const probe = await context.newPage()
  await probe.goto('/.well-known/jmap')
  const worker = await workerOf(probe, false)
  await page.close()
  await worker.push(verification)
  await expect.poll(async () => (await worker.shown()).some((n) => n.tag === 'push-verified')).toBe(true)
  expect((await subscriptions(user))[0]?.verificationCode).toBeNull()

  const reopened = await context.newPage()
  await stubPushManager(reopened, keys)
  await reopened.goto('/webmail/#/settings/notifications')
  await expect.poll(async () => (await subscriptions(user))[0]?.verificationCode).toBe(verification?.verificationCode)
  await expect(reopened.locator('[aria-live=polite]').first()).toHaveText('Notifications are on')
})

test('WM-NTF-011: a kept verification older than ten minutes is dropped, not answered', async ({ page, context }) => {
  await context.grantPermissions(['notifications'])
  const user = await newUser('ntf')
  const keys = service.subscription('stale')
  await stubPushManager(page, keys)
  await signIn(page, user, '#/settings/notifications')
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect.poll(() => service.messages(keys).find((m) => m['@type'] === 'PushVerification')).toBeTruthy()
  const verification = service.messages(keys).find((m) => m['@type'] === 'PushVerification')
  const probe = await context.newPage()
  await probe.goto('/.well-known/jmap')
  const worker = await workerOf(probe, false)
  await page.close()
  await worker.push(verification)
  await expect.poll(async () => (await worker.shown()).some((n) => n.tag === 'push-verified')).toBe(true)

  const reopened = await context.newPage()
  await stubPushManager(reopened, keys)
  await reopened.clock.setFixedTime(Date.now() + 11 * 60_000)
  await reopened.goto('/webmail/#/settings/notifications')
  await expect(reopened.locator('.app[data-status=ready]')).toBeAttached()
  // the kept code is read and removed, and nothing is sent to the server
  await expect
    .poll(() =>
      reopened.evaluate(
        () =>
          new Promise((ok) => {
            const open = indexedDB.open('webmail-prefs')
            open.onsuccess = () => {
              const get = open.result.transaction('prefs').objectStore('prefs').get('pendingVerify')
              get.onsuccess = () => ok(get.result ?? null)
            }
          }),
      ),
    )
    .toBeNull()
  expect((await subscriptions(user))[0]?.verificationCode).toBeNull()
})

const comeBack = (page: Page) =>
  page.evaluate(() => {
    let state = 'hidden'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
    state = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
  })

/** A device with notifications on, and a second subscription of the same device made behind its back. */
async function enabledDevice(page: Page, context: BrowserContext, name: string) {
  await context.grantPermissions(['notifications'])
  const user = await newUser('ntf')
  const keys = service.subscription(name)
  await stubPushManager(page, keys)
  await signIn(page, user, '#/settings/notifications')
  await turnOn(page, service, keys, await workerOf(page))
  const [mine] = await subscriptions(user)
  const set = (args: unknown) => jmap(user, [['PushSubscription/set', args, 's']])
  return { user, keys, mine: mine as Json, set }
}

test('WM-NTF-012: on every load the device keeps one subscription with the current types', async ({
  page,
  context,
}) => {
  test.fail(true, 'BUG w10-notif-01: refreshPush runs before the JMAP session is loaded, so a page load syncs nothing')
  const { user, keys, mine, set } = await enabledDevice(page, context, 'sync-load')
  expect((await set({ update: { [mine.id]: { types: ['Email'] } } }))[0]?.updated).toBeTruthy()
  await set({
    create: {
      x: {
        deviceClientId: mine.deviceClientId,
        url: `${service.url}/old-one`,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
      },
    },
  })
  expect(await subscriptions(user)).toHaveLength(2)
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await shot(page, 'w10-notif-01')
  await expect
    .poll(async () => (await subscriptions(user)).map((s) => [s.id, s.types]))
    .toEqual([[mine.id, ['EmailDelivery', 'CalendarAlert']]])
})

test('WM-NTF-012: when the page comes back to the front the subscription is moved, renewed and the older ones destroyed', async ({
  page,
  context,
}) => {
  const { user, keys, mine, set } = await enabledDevice(page, context, 'sync-return')
  // moved to the current types
  expect((await set({ update: { [mine.id]: { types: ['Email'] } } }))[0]?.updated).toBeTruthy()
  await comeBack(page)
  await expect.poll(async () => (await subscriptions(user))[0]?.types).toEqual(['EmailDelivery', 'CalendarAlert'])
  expect((await subscriptions(user))[0]?.id).toBe(mine.id)

  // an older subscription of the same device goes
  await set({
    create: {
      x: {
        deviceClientId: mine.deviceClientId,
        url: `${service.url}/old-one`,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
      },
    },
  })
  expect(await subscriptions(user)).toHaveLength(2)
  await comeBack(page)
  await expect.poll(async () => (await subscriptions(user)).map((s) => s.id)).toEqual([mine.id])

  // one within three days of its end is renewed
  await set({ update: { [mine.id]: { expires: new Date(Date.now() + 86_400_000).toISOString() } } })
  expect(Date.parse((await subscriptions(user))[0]?.expires)).toBeLessThan(Date.now() + 2 * 86_400_000)
  await comeBack(page)
  await expect
    .poll(async () => Date.parse((await subscriptions(user))[0]?.expires))
    .toBeGreaterThan(Date.now() + 5 * 86_400_000)
  expect((await subscriptions(user))[0]?.id).toBe(mine.id)
})

test('WM-NTF-013: once on, the tab offers no way to turn notifications off', async ({ page, context }) => {
  await context.grantPermissions(['notifications'])
  const keys = service.subscription('no-off')
  await stubPushManager(page, keys)
  await signIn(page, await newUser('ntf'), '#/settings/notifications')
  await turnOn(page, service, keys, await workerOf(page))
  const card = page.locator('.settings-body .card')
  expect(await card.getByRole('button').allTextContents()).toEqual(['Turn on notifications'])
  expect(await card.getByRole('switch').count()).toBe(0)
  expect(await card.getByRole('checkbox').allInnerTexts()).toHaveLength(
    await card.getByLabel('Show unread count on the app icon').count(),
  )
})
