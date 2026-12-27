import type { Page } from '@playwright/test'
import { suiteLogin } from '../../webmail/phone.ts'
import { removeStored } from './helpers-c.ts'
import { accountOf, ALICE, expect, jmap, test, unique } from './support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
const box = (page: Page, name: string) => page.locator(`.event-box[data-event="${name}"]`)

test('WM-CAL-116: an event made in a second session appears in the first without a reload; so does a new calendar', async ({
  page,
  open,
  browser,
  seed,
}) => {
  const name = unique('Live')
  const calendar = unique('Live calendar')
  await open('#/calendar/week/2030-03-12')
  await ready(page)
  await expect(page.locator('.cal-item').first()).toBeVisible()

  const other = await browser.newContext({ timezoneId: 'Europe/London', locale: 'en-GB' })
  const second = await other.newPage()
  try {
    await suiteLogin(second, 'chromium', ALICE, '#/calendar/week/2030-03-12')
    await ready(second)
    await second.keyboard.press('c')
    const dialog = second.getByRole('dialog', { name: 'New event' })
    await dialog.getByLabel('Title').fill(name)
    await dialog.getByLabel('Starts').fill('2030-03-12')
    await dialog.getByLabel('Start time').fill('10:00')
    await dialog.getByLabel('Ends', { exact: true }).fill('2030-03-12')
    await dialog.getByLabel('End time').fill('11:00')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(box(second, name)).toBeVisible()

    await expect(box(page, name)).toBeVisible()
    await expect(page.locator('.cal-col[data-day="2030-03-12"] .event-box')).toHaveAttribute('data-event', name)

    await seed.calendar(calendar)
    await expect(page.locator(`.cal-item[data-calendar="${calendar}"]`)).toBeVisible()
  } finally {
    await other.close()
    await removeStored(name)
  }
})

test('WM-CAL-117: when the event stream comes back after being unreachable, the calendar resyncs', async ({
  page,
  open,
  seed,
  watch,
}) => {
  const name = unique('Resync')
  watch.allow(/console: Failed to load resource: net::ERR_FAILED/)
  let reachable = false
  let refused = 0
  await page.route(/\/jmap\/eventsource/, async (route) => {
    if (reachable) return route.continue()
    refused++
    await route.abort()
  })
  await open('#/calendar/week/2030-03-12')
  await ready(page)
  await expect.poll(() => refused).toBeGreaterThan(0)
  await seed.event({ title: name, start: '2030-03-12T10:00' })
  const tried = refused
  await expect.poll(() => refused).toBeGreaterThan(tried)
  await expect(box(page, name)).toHaveCount(0)
  reachable = true
  await expect(box(page, name)).toBeVisible()
})

test('WM-CAL-119: in Calendar the Mail tab shows the unread count of the Inbox and a new message raises it', async ({
  page,
  open,
}) => {
  const unreadOf = async (): Promise<number> => {
    const label =
      (await page
        .getByRole('navigation', { name: 'Apps' })
        .getByRole('tab', { name: /^Mail/ })
        .getAttribute('aria-label')) ?? ''
    return Number(/(\d+) unread/.exec(label)?.[1] ?? 0)
  }
  const tab = page.getByRole('navigation', { name: 'Apps' }).getByRole('tab', { name: /^Mail/ })
  await open('')
  const inbox = Number(await page.locator('[data-role=inbox] .count').textContent())
  expect(inbox).toBeGreaterThan(0)
  await expect(tab).toHaveAccessibleName('Mail')
  await page.getByRole('tab', { name: 'Calendar' }).click()
  await ready(page)
  await expect(tab).toHaveAccessibleName(new RegExp(`^Mail, ${inbox} unread$`))
  await expect(tab.locator('.app-unread')).toHaveText(String(inbox))

  const accountId = await accountOf(ALICE)
  const [boxes] = await jmap(ALICE, [['Mailbox/get', { accountId, properties: ['role'] }, 'm']])
  const inboxId = ((boxes?.list ?? []) as { id: string; role: string | null }[]).find((m) => m.role === 'inbox')
    ?.id as string
  const subject = unique('Arrived in Calendar')
  const [made] = await jmap(ALICE, [
    [
      'Email/set',
      {
        accountId,
        create: {
          m: {
            mailboxIds: { [inboxId]: true },
            from: [{ name: 'Bob Builder', email: 'bob@suite.test' }],
            to: [{ email: ALICE.username }],
            subject,
            textBody: [{ partId: 't', type: 'text/plain' }],
            bodyValues: { t: { value: 'hello' } },
          },
        },
      },
      's',
    ],
  ])
  const id = made?.created?.m?.id as string
  expect(id).toBeTruthy()
  try {
    await expect.poll(unreadOf).toBeGreaterThan(inbox)
  } finally {
    await jmap(ALICE, [['Email/set', { accountId, destroy: [id] }, 'd']])
  }
})
