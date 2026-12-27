import type { BrowserContext, Page } from '@playwright/test'
import {
  admin,
  expect,
  type Json,
  accountOf,
  inboxId,
  jmap,
  newUser,
  putMail,
  signIn,
  stateChange,
  test,
  type Who,
  workerOf,
} from './support.ts'

// the full Chromium in headless mode shows notifications once the site may; the worker is driven as a push service would
test.use({ permissions: ['notifications'], expectedErrors: [/status of 404/] })

async function open(page: Page, who?: Who) {
  const user = who ?? (await newUser('ntf'))
  await signIn(page, user)
  const worker = await workerOf(page)
  return { user, worker, account: await accountOf(user) }
}

const titles = async (worker: Awaited<ReturnType<typeof workerOf>>) => (await worker.shown()).map((n) => n.title)
const day = (n: number) => `2026-12-0${n}T10:00:00Z`

/** Pushes `payload`, then a calendar alert: the worker handles pushes in turn, so the first is done when the alert shows. */
async function settle(worker: Awaited<ReturnType<typeof workerOf>>, payload: unknown, keep = false): Promise<void> {
  const tag = `settle-${Math.random().toString(36).slice(2)}`
  await worker.push(payload)
  await worker.push({ '@type': 'CalendarAlert', title: 'settled', body: '-', tag, url: '#/calendar/day/2030-01-01' })
  await expect.poll(async () => (await worker.shown()).some((n) => n.tag === tag)).toBe(true)
  // Chromium keeps only a handful of notifications of a site on screen
  if (!keep) await worker.dismiss(tag)
}

test('WM-NTF-027: several new messages in one push give one notification each, oldest first', async ({ page }) => {
  const { user, worker, account } = await open(page)
  await putMail(user, 'First of the day', { receivedAt: day(1) })
  await worker.push(stateChange(account))
  await expect.poll(() => titles(worker)).toEqual([expect.stringMatching(/: First of the day$/)])
  for (const [i, subject] of ['Second', 'Third', 'Fourth'].entries())
    await putMail(user, `${subject} of the day`, { receivedAt: day(2 + i) })
  await worker.push(stateChange(account))
  await expect.poll(async () => (await titles(worker)).length).toBe(4)
  // the list has no order; each notice carries the time it was made, which is the order the worker showed them in
  const made = (await worker.shown()).toSorted((a, b) => a.timestamp - b.timestamp)
  expect(made.map((n) => n.title.replace(/^.*: /, ''))).toEqual([
    'First of the day',
    'Second of the day',
    'Third of the day',
    'Fourth of the day',
  ])
})

test('WM-NTF-028: the first push, with no mark kept, shows only the newest unread message', async ({ page }) => {
  const { user, worker, account } = await open(page)
  for (const [i, subject] of ['Oldest', 'Middle', 'Newest'].entries())
    await putMail(user, `${subject} unread`, { receivedAt: day(1 + i) })
  await settle(worker, stateChange(account), true)
  expect((await titles(worker)).filter((t) => t !== 'settled')).toEqual([expect.stringMatching(/: Newest unread$/)])
})

test('WM-NTF-029: a push for a shared account the user reads names the account and opens its route', async ({
  page,
}) => {
  const user = await newUser('ntf')
  const name = `team${Date.now().toString(36)}@suite.test`
  const shared = await admin('POST', '/directory/principals', {
    kind: 'shared',
    name,
    emails: [name],
    displayName: 'Front desk',
  })
  await admin('PUT', `/accounts/${shared.account}/shares/${user.username}`, {
    rights: { mailbox: 'lrswipkte' },
    send: 'as',
  })
  await expect
    .poll(
      async () =>
        (await jmap(user, [['Mailbox/get', { accountId: shared.account, ids: null }, 'm']]))[0]?.list !== undefined,
    )
    .toBe(true)
  const sharedInbox = (
    await jmap(user, [['Mailbox/get', { accountId: shared.account, ids: null }, 'm']])
  )[0]?.list.find((m: Json) => m.role === 'inbox').id
  const id = await putMail(user, 'Printer jam', { account: shared.account, mailboxId: sharedInbox })
  const { worker } = await open(page, user)
  await settle(worker, stateChange(shared.account), true)
  const notice = (await worker.shown()).find((n) => n.title.endsWith(': Printer jam'))
  // the account is named as the session names it: by its address, where the sidebar shows the display name
  expect(notice?.title).toBe(`${name}: Dana Scully: Printer jam`)
  expect(notice?.url).toMatch(new RegExp(`/webmail/#/account/${shared.account}/mailbox/${sharedInbox}/thread/${id}$`))
})

test('WM-NTF-030: mail that is read, or is not in the Inbox, does not notify', async ({ page }) => {
  const { user, worker, account } = await open(page)
  await putMail(user, 'Seen already', { receivedAt: day(1) })
  await worker.push(stateChange(account))
  await expect.poll(() => titles(worker)).toHaveLength(1)
  const [made] = await jmap(user, [['Mailbox/set', { accountId: account, create: { f: { name: 'Elsewhere' } } }, 'f']])
  await putMail(user, 'Read in the Inbox', { receivedAt: day(2), read: true })
  await putMail(user, 'Unread elsewhere', { receivedAt: day(3), mailboxId: made?.created.f.id })
  await settle(worker, stateChange(account), true)
  expect(await titles(worker)).toEqual([expect.stringMatching(/: Seen already$/), 'settled'])
  // and a plain unread Inbox message after them still does
  await putMail(user, 'Unread in the Inbox', { receivedAt: day(4) })
  await worker.push(stateChange(account))
  await expect.poll(async () => (await titles(worker)).some((t) => t.endsWith(': Unread in the Inbox'))).toBe(true)
})

test('WM-NTF-032: malformed and foreign payloads show nothing', async ({ page }) => {
  const { worker, account } = await open(page)
  const ignored: unknown[] = [
    '{not json',
    '"a string"',
    { '@type': 'CalendarAlert', title: 'No route', body: 'b', tag: 't1', url: 'https://example.org/#/x' },
    { '@type': 'CalendarAlert', title: 'No url', body: 'b', tag: 't2' },
    { '@type': 'CalendarAlert', title: 5, body: 'b', tag: 't3', url: '#/calendar' },
    { '@type': 'Mystery', changed: { [account]: { EmailDelivery: '1' } } },
    { '@type': 'StateChange', changed: { [account]: { Mailbox: '7' } } },
    { '@type': 'PushVerification', pushSubscriptionId: 'only-an-id' },
  ]
  // a push that shows nothing is followed by one that does, so the browser's rule that every push shows something
  // is not what ends the test
  for (const payload of ignored) await settle(worker, payload)
  expect(await worker.shown()).toEqual([])
})

test('WM-NTF-033: a verification push tells the open page, is kept for it and shows a notice', async ({ page }) => {
  const { worker } = await open(page)
  await page.evaluate(() => {
    const seen: unknown[] = []
    ;(window as unknown as { seen: unknown[] }).seen = seen
    navigator.serviceWorker.addEventListener('message', (e) => seen.push(e.data))
  })
  await worker.push({ '@type': 'PushVerification', pushSubscriptionId: 'P1', verificationCode: 'c0de' })
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { seen: unknown[] }).seen))
    .toContainEqual({ type: 'push-verify', id: 'P1', code: 'c0de' })
  await expect
    .poll(async () => (await worker.shown()).find((n) => n.tag === 'push-verified'))
    .toMatchObject({ title: 'Notifications are on', body: 'New mail and calendar alerts will appear here.' })
})

/** Dispatches a tap on the notification with `tag`, in the worker, as the browser does when it is chosen on screen. */
async function tap(context: BrowserContext, tag: string): Promise<void> {
  const worker = context.serviceWorkers().find((w) => w.url().endsWith('/webmail/sw.js'))
  if (!worker) throw new Error('no webmail worker')
  await worker.evaluate(async (tag) => {
    const sw = self as unknown as {
      registration: { getNotifications(filter: { tag: string }): Promise<unknown[]> }
      NotificationEvent: new (type: string, init: { notification: unknown }) => Event
      dispatchEvent(event: Event): boolean
    }
    const [notification] = await sw.registration.getNotifications({ tag })
    if (!notification) throw new Error(`no notification ${tag}`)
    sw.dispatchEvent(new sw.NotificationEvent('notificationclick', { notification }))
  }, tag)
}

test('WM-NTF-035: choosing a mail notification moves the open window to the message, in no new window', async ({
  page,
  context,
}) => {
  const { user, worker, account } = await open(page)
  const id = await putMail(user, 'Open me', { receivedAt: day(1) })
  const inbox = await inboxId(user)
  await worker.push(stateChange(account))
  await expect.poll(() => titles(worker)).toHaveLength(1)
  await tap(context, id)
  await expect(page).toHaveURL(new RegExp(`/webmail/#/mailbox/${inbox}/thread/${id}$`))
  await expect(page.locator('.thread-subject')).toHaveText('Open me')
  expect(context.pages()).toHaveLength(1)
  expect(await worker.shown()).toEqual([])
})

test("WM-NTF-037: choosing a calendar alert opens the event's day", async ({ page, context }) => {
  const { worker } = await open(page)
  await worker.push({
    '@type': 'CalendarAlert',
    title: 'Standup',
    body: 'Starts now',
    tag: 'alert-E1-a1',
    url: '#/calendar/day/2030-01-01',
  })
  await expect.poll(() => titles(worker)).toEqual(['Standup'])
  await tap(context, 'alert-E1-a1')
  await expect(page).toHaveURL(/\/webmail\/#\/calendar\/day\/2030-01-01$/)
  await expect(page.getByRole('heading', { name: /January 1, 2030|Tuesday, January 1/ }).first()).toBeVisible()
})

test('WM-NTF-036: with the app closed the worker asks to open the app at the message', async ({ page, context }) => {
  // Chromium lets a worker open a window only for a real tap on a notification (InvalidAccessError otherwise), so the
  // worker's request is recorded and the address it asks for is opened here.
  const { user, worker, account } = await open(page)
  const id = await putMail(user, 'Open me later', { receivedAt: day(1) })
  const inbox = await inboxId(user)
  await worker.push(stateChange(account))
  await expect.poll(() => titles(worker)).toHaveLength(1)
  const probe = await context.newPage()
  await probe.goto('/.well-known/jmap')
  await page.close()
  const sw = context.serviceWorkers().find((w) => w.url().endsWith('/webmail/sw.js'))
  await sw?.evaluate(() => {
    const asked: string[] = []
    ;(self as unknown as { asked: string[] }).asked = asked
    const { Clients } = self as unknown as { Clients: { prototype: { openWindow(url: string | URL): Promise<null> } } }
    Clients.prototype.openWindow = async (url: string | URL) => {
      asked.push(String(url))
      return null
    }
  })
  await tap(context, id)
  const asked = await sw?.evaluate(() => (self as unknown as { asked: string[] }).asked)
  expect(asked).toHaveLength(1)
  expect(asked?.[0]).toMatch(new RegExp(`/webmail/#/mailbox/${inbox}/thread/${id}$`))
  const reopened = await context.newPage()
  await reopened.goto(asked?.[0] as string)
  await expect(reopened.locator('.thread-subject')).toHaveText('Open me later')
})

test('WM-NTF-039: the worker controls the page after a reload and is asked to update when the page comes back', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const original = ServiceWorkerRegistration.prototype.update
    ServiceWorkerRegistration.prototype.update = function (this: ServiceWorkerRegistration) {
      sessionStorage.setItem('updates', String(Number(sessionStorage.getItem('updates') ?? 0) + 1))
      return original.call(this)
    }
  })
  await open(page)
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/\/webmail\/sw\.js$/)
  const updates = () => page.evaluate(() => Number(sessionStorage.getItem('updates') ?? 0))
  const before = await updates()
  await page.evaluate(() => {
    let state = 'hidden'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
    state = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect.poll(updates).toBeGreaterThan(before)
})
