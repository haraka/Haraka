import type { Page } from '@playwright/test'
import { accountOf, expect, type Json, jmap, newUser, shot, signIn, test, workerOf } from './support.ts'

// a notification needs the site's permission; the event's day is read in one time zone
test.use({ permissions: ['notifications'], timezoneId: 'UTC' })

const CALENDARS = 'urn:ietf:params:jmap:calendars'
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')

/** An event two days from now whose alert falls due a few seconds from now, so the day of the event is not today. */
async function alertSoon(page: Page) {
  const user = await newUser('alert')
  await signIn(page, user, '#/')
  const worker = await workerOf(page)
  const account = await accountOf(user)
  const [calendars] = await jmap(user, [['Calendar/get', { accountId: account, ids: null }, 'c']], [CALENDARS])
  const calendarId = calendars?.list[0].id
  const eventDay = new Date(Date.now() + 2 * 86_400_000)
  const day = eventDay.toISOString().slice(0, 10)
  const [made] = await jmap(
    user,
    [
      [
        'CalendarEvent/set',
        {
          accountId: account,
          create: {
            e: {
              calendarIds: { [calendarId]: true },
              title: 'Planning review',
              start: `${day}T12:00:00`,
              timeZone: 'Etc/UTC',
              duration: 'PT1H',
              alerts: {
                a1: { '@type': 'Alert', trigger: { '@type': 'AbsoluteTrigger', when: iso(Date.now() + 8_000) } },
              },
            },
          },
        },
        'e',
      ],
    ],
    [CALENDARS],
  )
  const event = made?.created?.e as Json
  expect(event, JSON.stringify(made)).toBeTruthy()
  return { worker, day, tag: `alert-${event.id}-a1` }
}

test('WM-NTF-038: an alert that falls due while the page is open shows in the page and as a notification', async ({
  page,
}) => {
  const { worker, tag } = await alertSoon(page)
  const list = page.getByRole('alert', { name: 'Calendar alerts' })
  await expect(list.getByText('Planning review')).toBeVisible({ timeout: 30_000 })
  await expect(list.getByRole('button', { name: 'Dismiss' })).toBeVisible()
  await expect
    .poll(async () => (await worker.shown()).find((n) => n.tag === tag))
    .toMatchObject({ title: 'Planning review' })
  await list.getByRole('button', { name: 'Dismiss' }).click()
  await expect(list).toHaveCount(0)
})

test("WM-NTF-038: the page's own notification for an alert opens the event's day", async ({ page }) => {
  test.fail(true, 'BUG w10-notif-02: the in-page alert notification opens today, not the day of the event')
  const { worker, day, tag } = await alertSoon(page)
  await expect.poll(async () => (await worker.shown()).find((n) => n.tag === tag), { timeout: 30_000 }).toBeTruthy()
  const notice = (await worker.shown()).find((n) => n.tag === tag)
  await expect(page.getByRole('alert', { name: 'Calendar alerts' })).toBeVisible()
  await shot(page, 'w10-notif-02')
  expect(notice?.url).toMatch(new RegExp(`/webmail/#/calendar/day/${day}$`))
})
