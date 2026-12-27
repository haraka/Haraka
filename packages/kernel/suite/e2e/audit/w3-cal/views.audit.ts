import type { Page } from '@playwright/test'
import { expect, test, unique } from './support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const title = (page: Page) => page.locator('.cal-title')
const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
const view = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
/** Midday on 16 June 2027 in London: a Wednesday, so the week is Monday 14 to Sunday 20 June. */
const TODAY = new Date('2027-06-16T11:00:00Z')

test('WM-CAL-001: the Calendar tab opens this week with the sidebar', async ({ page, open }) => {
  await page.clock.setFixedTime(TODAY)
  await open()
  await page.getByRole('tab', { name: 'Calendar' }).click()
  await expect(page).toHaveURL(/#\/calendar$/)
  await ready(page)
  await expect(view(page, 'Week')).toHaveAttribute('aria-pressed', 'true')
  await expect(title(page)).toHaveText('14 – 20 Jun 2027')
  await expect(page.locator('.cal-col')).toHaveCount(7)
  await expect(page.getByRole('region', { name: 'Month' })).toContainText('June 2027')
  await expect(page.locator('.calendar-list').getByRole('heading', { name: 'Calendars' })).toBeVisible()
  await expect(page.locator('.cal-item[data-calendar="Calendar"]')).toHaveCount(1)
})

test('WM-CAL-003: the hash route carries view and date; a reload keeps them', async ({ page, open }) => {
  await open('#/calendar/month/2027-03-15')
  await ready(page)
  await expect(title(page)).toHaveText('March 2027')
  await expect(view(page, 'Month')).toHaveAttribute('aria-pressed', 'true')
  const cells = await page.locator('.month-cell').count()
  expect(cells % 7).toBe(0)
  await expect(page.getByRole('region', { name: 'Month' }).locator('.in-view')).toHaveCount(cells)
  await page.reload()
  await ready(page)
  await expect(page).toHaveURL(/#\/calendar\/month\/2027-03-15$/)
  await expect(title(page)).toHaveText('March 2027')
})

test('WM-CAL-004: an unknown view falls back to the week; a date that is not a date to today', async ({
  page,
  open,
}) => {
  await page.clock.setFixedTime(TODAY)
  await open('#/calendar/foo/2027-05-12')
  await ready(page)
  await expect(view(page, 'Week')).toHaveAttribute('aria-pressed', 'true')
  await expect(title(page)).toHaveText('10 – 16 May 2027')
  await page.goto('/webmail/#/calendar/week/not-a-date')
  await expect(title(page)).toHaveText('14 – 20 Jun 2027')
  await page.goto('/webmail/#/calendar/day/2027-5-3')
  await expect(title(page)).toHaveText('Wednesday, 16 June 2027')
})

test('WM-CAL-004: an impossible date such as 2027-13-45 falls back to today', async ({ page, open }) => {
  test.fail(
    true,
    'BUG w3-cal-01: #/calendar/week/2027-13-45 shows 14 – 20 Feb 2028 (the date rolls over) instead of today',
  )
  await page.clock.setFixedTime(TODAY)
  await open('#/calendar/week/2027-13-45')
  await ready(page)
  await expect(title(page)).toHaveText('14 – 20 Jun 2027', { timeout: 2000 })
})

test('WM-CAL-005: g then c goes to the calendar', async ({ page, open }) => {
  await open()
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  await page.keyboard.press('g')
  await page.keyboard.press('c')
  await expect(page).toHaveURL(/#\/calendar$/)
  await ready(page)
})

test('WM-CAL-008: the week view has seven days, an all-day row and a 24 hour grid', async ({ page, open, seed }) => {
  const name = unique('Week check')
  await seed.event({ title: name, start: '2027-05-12T10:00' })
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  await expect(title(page)).toHaveText('10 – 16 May 2027')
  await expect(page.locator('.cal-col')).toHaveCount(7)
  const heads = [
    'Monday 10 May',
    'Tuesday 11 May',
    'Wednesday 12 May',
    'Thursday 13 May',
    'Friday 14 May',
    'Saturday 15 May',
    'Sunday 16 May',
  ]
  for (const [i, head] of heads.entries()) await expect(page.locator('.day-head').nth(i)).toHaveAccessibleName(head)
  await expect(page.locator('.cal-allday')).toContainText('all day')
  await expect(page.locator('.hours .hour-label')).toHaveCount(24)
  expect((await page.locator('.cal-body').boundingBox())?.height).toBe(24 * 48)
  await expect(page.locator('.cal-col[data-day="2027-05-12"] .event-box')).toHaveAttribute('data-event', name)
})

test('WM-CAL-009: the Day button and key show one day', async ({ page, open }) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  await view(page, 'Day').click()
  await expect(page).toHaveURL(/#\/calendar\/day\/2027-05-12$/)
  await expect(page.locator('.cal-col')).toHaveCount(1)
  await expect(title(page)).toHaveText('Wednesday, 12 May 2027')
  await page.keyboard.press('w')
  await page.keyboard.press('d')
  await expect(page).toHaveURL(/#\/calendar\/day\/2027-05-12$/)
})

test('WM-CAL-010: the month view has week rows, weekday heads, chips and dimmed neighbours', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Month chip')
  await seed.event({ title: name, start: '2027-05-12T10:00' })
  await open('#/calendar/month/2027-05-12')
  await ready(page)
  await view(page, 'Month').click()
  await expect(page.locator('.month-head')).toHaveText(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'])
  await expect(page.locator('.month-cell')).toHaveCount(42)
  await expect(page.locator('.month-cell.other')).toHaveCount(11)
  await expect(page.locator('.month-cell:not(.other)')).toHaveCount(31)
  await expect(page.locator('.month-cell[data-day="2027-05-12"] .month-event')).toContainText(name)
  await page.goto('/webmail/#/calendar/month/2027-02-10')
  await expect(page.locator('.month-cell')).toHaveCount(28)
})

test('WM-CAL-011: the agenda lists the next 30 days with all-day events first', async ({ page, open, seed }) => {
  const timed = unique('Agenda timed')
  const allDay = unique('Agenda allday')
  await seed.event({
    title: timed,
    start: '2027-05-12T09:00',
    duration: 'PT30M',
    location: 'Room 5',
    rule: { frequency: 'weekly', count: 2 },
  })
  await seed.event({ title: allDay, start: '2027-05-12', allDay: true })
  await seed.event({ title: `${timed} far`, start: '2027-06-20T09:00' })
  await open('#/calendar/agenda/2027-05-10')
  await ready(page)
  const day = page.getByRole('region', { name: 'Wednesday 12 May' })
  await expect(day.locator('.agenda-event')).toHaveCount(2)
  await expect(day.locator('.agenda-event').nth(0)).toContainText(allDay)
  await expect(day.locator('.agenda-event').nth(0)).toContainText('All day')
  const row = day.locator('.agenda-event').nth(1)
  await expect(row.locator('.agenda-time')).toHaveText('9:00 – 9:30')
  await expect(row).toContainText(timed)
  await expect(row).toContainText('Room 5')
  await expect(row).toContainText('repeats')
  await expect(page.getByRole('region', { name: 'Wednesday 19 May' }).locator('.agenda-event')).toContainText('repeats')
  await expect(page.locator('.agenda-event', { hasText: `${timed} far` })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: /^Wednesday 12 May/ })).toBeVisible()
})

test('WM-CAL-012: an agenda with nothing in it says so', async ({ page, open }) => {
  await open('#/calendar/agenda/2031-01-01')
  await ready(page)
  await expect(page.locator('.cal-agenda')).toContainText('Nothing in the next 30 days.')
  await expect(page.locator('.agenda-day')).toHaveCount(0)
})

test('WM-CAL-013: the view switcher marks the current view and names its key', async ({ page, open }) => {
  await open('#/calendar/month/2027-05-12')
  await ready(page)
  const group = page.getByRole('group', { name: 'View' })
  const keys = { Day: 'd', Week: 'w', Month: 'm', Agenda: 'a' }
  for (const [name, key] of Object.entries(keys)) {
    const button = group.getByRole('button', { name, exact: true })
    await expect(button).toHaveAttribute('title', `${name} (${key})`)
    await expect(button).toHaveAttribute('aria-keyshortcuts', key)
    const current = name === 'Month'
    await expect(button).toHaveAttribute('aria-pressed', String(current))
    if (current) await expect(button).toHaveClass(/\bcurrent\b/)
    else await expect(button).not.toHaveClass(/\bcurrent\b/)
  }
  await group.getByRole('button', { name: 'Agenda', exact: true }).click()
  await expect(group.getByRole('button', { name: 'Agenda', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(group.getByRole('button', { name: 'Month', exact: true })).toHaveAttribute('aria-pressed', 'false')
})

test('WM-CAL-014: the toolbar title is a polite live region in the language of the app', async ({ page, open }) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  await expect(title(page)).toHaveJSProperty('tagName', 'H2')
  await expect(title(page)).toHaveAttribute('aria-live', 'polite')
  await expect(title(page)).toHaveText('10 – 16 May 2027')
  await view(page, 'Day').click()
  await expect(title(page)).toHaveText('Wednesday, 12 May 2027')
  await view(page, 'Month').click()
  await expect(title(page)).toHaveText('May 2027')
  await page.keyboard.press('n')
  await expect(title(page)).toHaveText('June 2027')
  await view(page, 'Agenda').click()
  await expect(title(page)).toHaveText('12 Jun – 11 Jul 2027')
  await page.goto('/webmail/?lang=fr-CA#/calendar/month/2027-05-12')
  await expect(title(page)).toHaveText('mai 2027')
})

test('WM-CAL-015: Previous, Today and Next move the period', async ({ page, open }) => {
  await page.clock.setFixedTime(TODAY)
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  const nav = page.locator('.cal-nav')
  await nav.getByRole('button', { name: 'Next' }).click()
  await expect(page).toHaveURL(/#\/calendar\/week\/2027-05-19$/)
  await nav.getByRole('button', { name: 'Previous' }).click()
  await nav.getByRole('button', { name: 'Previous' }).click()
  await expect(page).toHaveURL(/#\/calendar\/week\/2027-05-05$/)
  await nav.getByRole('button', { name: 'Today' }).click()
  await expect(page).toHaveURL(/#\/calendar\/week\/2027-06-16$/)
  await expect(title(page)).toHaveText('14 – 20 Jun 2027')
})

test('WM-CAL-016: each view steps by its own length, a month clamps the day', async ({ page, open }) => {
  const next = (p: Page) => p.locator('.cal-nav').getByRole('button', { name: 'Next' }).click()
  await open('#/calendar/day/2027-01-31')
  await ready(page)
  await next(page)
  await expect(page).toHaveURL(/#\/calendar\/day\/2027-02-01$/)
  await page.goto('/webmail/#/calendar/week/2027-01-31')
  await next(page)
  await expect(page).toHaveURL(/#\/calendar\/week\/2027-02-07$/)
  await page.goto('/webmail/#/calendar/month/2027-01-31')
  await next(page)
  await expect(page).toHaveURL(/#\/calendar\/month\/2027-02-28$/)
  await page.goto('/webmail/#/calendar/month/2028-01-31')
  await next(page)
  await expect(page).toHaveURL(/#\/calendar\/month\/2028-02-29$/)
  await page.goto('/webmail/#/calendar/agenda/2027-01-31')
  await next(page)
  await expect(page).toHaveURL(/#\/calendar\/agenda\/2027-03-02$/)
})
