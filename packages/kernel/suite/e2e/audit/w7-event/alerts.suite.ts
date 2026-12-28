import type { Page } from '@playwright/test'
import {
  ALICE,
  BOB,
  createEvent,
  eventOf,
  evidence,
  expect,
  fireIn,
  type Json,
  localIn,
  openReady,
  test,
} from './support.ts'

test.use({ timezoneId: 'America/New_York', locale: 'en-GB' })

const alertsBox = (page: Page) => page.getByRole('alert', { name: 'Calendar alerts' })
const wait = { timeout: 30_000 }

/** How the page words a start: "Mon, 4 Oct, 10:00" in the browser's zone. */
const words = (page: Page, ms: number, allDay = false): Promise<string> =>
  page.evaluate(
    ([t, day]) =>
      new Intl.DateTimeFormat('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        ...(day ? { timeZone: 'UTC' } : { hour: 'numeric', minute: '2-digit' }),
      }).format(t as number),
    [ms, allDay] as const,
  )

test('WM-ALR-001 / WM-ALR-006: an alert that falls due shows in the page: the title in bold, the start, Dismiss; the box is announced', async ({
  page,
}) => {
  await openReady(page)
  const fired = await fireIn(ALICE, 5, { title: 'ALR-001 standup' })
  const box = alertsBox(page)
  await expect(box).toBeVisible(wait)
  await expect(box).toHaveAttribute('role', 'alert')
  await expect(box).toHaveAttribute('aria-label', 'Calendar alerts')
  await expect(box).toHaveClass(/cal-alerts/)
  const row = box.locator('.cal-alert').filter({ hasText: 'ALR-001 standup' })
  await expect(row.locator('strong')).toHaveText('ALR-001 standup')
  await expect(row.locator('.muted')).toHaveText(await words(page, fired.due))
  await expect(row.getByRole('button', { name: 'Dismiss' })).toBeVisible()
  expect(await row.locator('strong').evaluate((el) => Number(getComputedStyle(el).fontWeight))).toBeGreaterThanOrEqual(
    600,
  )
})

test('WM-ALR-002: an alert reads "(No title)" for an empty title, the date only for all day, the start in the browser zone for another zone', async ({
  page,
}) => {
  await openReady(page)
  const untitled = await fireIn(ALICE, 4, { title: '' })
  await expect(alertsBox(page).locator('.cal-alert strong')).toHaveText('(No title)', wait)
  void untitled
  // all day: a floating date; its alert falls due `offset` after midnight UTC of that day
  const due = Math.ceil((Date.now() + 6000) / 1000) * 1000
  const today = new Date(due).toISOString().slice(0, 10)
  await createEvent(ALICE, {
    title: 'ALR-002 all day',
    start: `${today}T00:00:00`,
    showWithoutTime: true,
    duration: 'P1D',
    alerts: {
      a1: {
        '@type': 'Alert',
        trigger: { '@type': 'OffsetTrigger', offset: `PT${(due - Date.parse(`${today}T00:00:00Z`)) / 1000}S` },
      },
    },
  })
  const allDay = alertsBox(page).locator('.cal-alert').filter({ hasText: 'ALR-002 all day' })
  await expect(allDay).toBeVisible(wait)
  await expect(allDay.locator('.muted')).toHaveText(await words(page, Date.parse(`${today}T00:00:00Z`), true))
  await expect(allDay.locator('.muted')).not.toContainText(':')
  // another zone: the start is a Los Angeles wall clock; the page shows it in New York
  const zoned = await fireIn(ALICE, 5, { title: 'ALR-002 Los Angeles', timeZone: 'America/Los_Angeles' })
  const row = alertsBox(page).locator('.cal-alert').filter({ hasText: 'ALR-002 Los Angeles' })
  await expect(row).toBeVisible(wait)
  await expect(row.locator('.muted')).toHaveText(await words(page, zoned.due))
})

test('WM-ALR-003: Dismiss removes the entry at once and acknowledges the alert on the event', async ({ page }) => {
  await openReady(page)
  const fired = await fireIn(ALICE, 4, { title: 'ALR-003 dismiss' })
  const row = alertsBox(page).locator('.cal-alert').filter({ hasText: 'ALR-003 dismiss' })
  await expect(row).toBeVisible(wait)
  expect((await eventOf(ALICE, fired.id)).alerts.a1.acknowledged).toBeUndefined()
  await row.getByRole('button', { name: 'Dismiss' }).click()
  await expect(row).toHaveCount(0)
  await expect
    .poll(async () => ((await eventOf(ALICE, fired.id)).alerts as Json).a1.acknowledged as string | undefined)
    .toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  const acknowledged = Date.parse(((await eventOf(ALICE, fired.id)).alerts as Json).a1.acknowledged)
  expect(Math.abs(acknowledged - Date.now())).toBeLessThan(60_000)
  expect(acknowledged).toBeGreaterThanOrEqual(fired.due - 1000)
})

test('WM-ALR-004: when the acknowledging write fails the entry is gone and an error message shows', async ({
  page,
}) => {
  await openReady(page)
  const fired = await fireIn(ALICE, 4, { title: 'ALR-004 fails' })
  const row = alertsBox(page).locator('.cal-alert').filter({ hasText: 'ALR-004 fails' })
  await expect(row).toBeVisible(wait)
  await page.route('**/jmap/api', (route) => {
    const calls = (route.request().postDataJSON() as { methodCalls: [string, unknown, string][] }).methodCalls
    const set = calls.find(([name]) => name === 'CalendarEvent/set')
    if (!set) return route.continue()
    return route.fulfill({
      json: {
        methodResponses: [['error', { type: 'serverFail', description: 'No room to write' }, set[2]]],
        sessionState: 's',
      },
    })
  })
  await row.getByRole('button', { name: 'Dismiss' }).click()
  await expect(row).toHaveCount(0)
  await expect(page.getByRole('status').filter({ hasText: /write|serverFail/ })).toBeVisible()
  expect(((await eventOf(ALICE, fired.id)).alerts as Json).a1.acknowledged).toBeUndefined()
})

test('WM-ALR-005: several alerts stack and each is dismissed alone', async ({ page }) => {
  await openReady(page)
  await fireIn(ALICE, 5, { title: 'ALR-005 first' })
  await fireIn(ALICE, 5, { title: 'ALR-005 second' })
  const rows = alertsBox(page).locator('.cal-alert')
  await expect(rows).toHaveCount(2, wait)
  await rows.filter({ hasText: 'ALR-005 first' }).getByRole('button', { name: 'Dismiss' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('ALR-005 second')
  await rows.first().getByRole('button', { name: 'Dismiss' }).click()
  await expect(alertsBox(page)).toHaveCount(0)
})

test('WM-ALR-013: the page lists no alert of a cancelled event or of one the user declined', async ({ page }) => {
  await openReady(page)
  await fireIn(ALICE, 5, { title: 'ALR-013 cancelled', status: 'cancelled' })
  await fireIn(ALICE, 5, {
    title: 'ALR-013 declined',
    participants: {
      me: {
        '@type': 'Participant',
        name: 'Alice',
        calendarAddress: `mailto:${ALICE.username}`,
        participationStatus: 'declined',
      },
      org: {
        '@type': 'Participant',
        name: 'Bob',
        calendarAddress: `mailto:${BOB.username}`,
        participationStatus: 'accepted',
        isOwner: true,
      },
    },
  })
  await fireIn(ALICE, 9, { title: 'ALR-013 kept' })
  const rows = alertsBox(page).locator('.cal-alert')
  // it is due four seconds after the other two: when it shows, theirs had their turn
  await expect(rows.filter({ hasText: 'ALR-013 kept' })).toHaveCount(1, wait)
  await expect(rows.filter({ hasText: 'ALR-013 cancelled' })).toHaveCount(0)
  await expect(rows.filter({ hasText: 'ALR-013 declined' })).toHaveCount(0)
})

test('WM-ALR-014: the alert of a repeating event names the occurrence, not the series start', async ({ page }) => {
  await openReady(page)
  const week = 7 * 86_400_000
  // first occurrence a week ago, the second 10 minutes and a few seconds from now: the alert is due in a few seconds
  const second = Math.ceil((Date.now() + 600_000 + 5000) / 1000) * 1000
  await createEvent(ALICE, {
    title: 'ALR-014 weekly',
    start: localIn('Etc/UTC', second - week),
    timeZone: 'Etc/UTC',
    recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 2 },
    alerts: { a1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' } } },
  })
  const row = alertsBox(page).locator('.cal-alert').filter({ hasText: 'ALR-014 weekly' })
  await expect(row).toBeVisible(wait)
  const occurrence = await words(page, second)
  const series = await words(page, second - week)
  expect(occurrence).not.toBe(series)
  await expect(row.locator('.muted')).toHaveText(occurrence)
})

test('WM-ALR-017: the list of alerts is kept in memory only: a reload empties it', async ({ page }) => {
  await openReady(page)
  await fireIn(ALICE, 4, { title: 'ALR-017 gone on reload' })
  const row = alertsBox(page).locator('.cal-alert').filter({ hasText: 'ALR-017 gone on reload' })
  await expect(row).toBeVisible(wait)
  await page.reload()
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await expect(alertsBox(page)).toHaveCount(0)
  await expect(page.locator('.cal-alert')).toHaveCount(0)
})

test('WM-ALR-001: the alert box does not cover the Options button while it shows', async ({ page }) => {
  await openReady(page)
  await fireIn(ALICE, 4, { title: 'ALR-001 over the toolbar' })
  await expect(alertsBox(page)).toBeVisible(wait)
  await page.screenshot({ path: evidence('w7-event-03') })
  await page
    .locator('.cal-toolbar')
    .getByRole('button', { name: 'Options', exact: true })
    .click({ trial: true, timeout: 3000 })
})
