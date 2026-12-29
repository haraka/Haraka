import type { Page } from '@playwright/test'
import { ALICE, expect, storedEvents, test, unique } from './support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
const col = (page: Page, day: string) => page.locator(`.cal-col[data-day="${day}"]`)
const optionsMenu = async (page: Page) => {
  await page.getByRole('button', { name: 'Options' }).click()
}
const weekStart = async (page: Page, name: string | RegExp) => {
  await optionsMenu(page)
  await page.getByRole('menuitem', { name: 'Week starts on' }).click()
  await page.getByRole('menuitemcheckbox', { name }).click()
}
const heads = (page: Page) => page.locator('.day-head')

test('WM-CAL-017: the Options menu offers New event and the week start', async ({ page, open }) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  const button = page.locator('.cal-toolbar').getByRole('button', { name: 'Options' })
  await expect(button).toHaveAttribute('aria-haspopup', 'menu')
  await button.click()
  const menu = page.getByRole('menu', { name: 'Calendar options' })
  await expect(menu).toBeVisible()
  const newEvent = menu.getByRole('menuitem', { name: 'New event' })
  await expect(newEvent).toContainText('c')
  await expect(menu.getByRole('menuitem', { name: 'Week starts on' })).toHaveAttribute('aria-haspopup', 'menu')
  await newEvent.click()
  await expect(page.getByRole('dialog', { name: 'New event' })).toBeVisible()
})

test('WM-CAL-018: the region default week start removes the stored choice', async ({ page, open }) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  await weekStart(page, 'Sunday')
  await expect(heads(page).first()).toHaveAccessibleName(/Sunday 9 May/)
  expect(await page.evaluate(() => localStorage.getItem('webmail.weekStart'))).toBe('0')
  await weekStart(page, /region/)
  await expect(heads(page).first()).toHaveAccessibleName(/Monday 10 May/)
  expect(await page.evaluate(() => localStorage.getItem('webmail.weekStart'))).toBeNull()
})

test.describe('en-US', () => {
  test.use({ locale: 'en-US' })
  test('WM-CAL-018: the region default of en-US is Sunday', async ({ page, open }) => {
    await open('#/calendar/week/2027-05-12')
    await ready(page)
    await expect(heads(page).first()).toHaveAccessibleName(/Sunday, May 9|Sunday 9 May|Sunday/)
    await expect(heads(page).first()).toContainText('Sun')
    await expect(page.locator('.mini-grid th').first()).toHaveAttribute('abbr', 'Sunday')
  })
})

test('WM-CAL-019: Monday, Sunday and Saturday restart the grids and survive a reload', async ({ page, open }) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  const first = { Monday: 'Monday 10 May', Sunday: 'Sunday 9 May', Saturday: 'Saturday 8 May' }
  for (const [name, head] of Object.entries(first)) {
    await weekStart(page, name)
    await expect(heads(page).first()).toHaveAccessibleName(head)
    await expect(page.locator('.mini-grid th').first()).toHaveAttribute('abbr', name)
    await expect(page.locator('.mini-grid th')).toHaveCount(7)
  }
  await page.reload()
  await ready(page)
  await expect(heads(page).first()).toHaveAccessibleName('Saturday 8 May')
  await view(page, 'Month')
  await expect(page.locator('.month-head').first()).toHaveText('Sat')
  await expect(page.locator('.month-cell').first()).toHaveAttribute('data-day', '2027-05-01')
  await expect(page.locator('.mini-grid th').first()).toHaveAttribute('abbr', 'Saturday')
  expect(await page.evaluate(() => localStorage.getItem('webmail.weekStart'))).toBe('6')
})

async function view(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name, exact: true }).click()
}

test('WM-CAL-020: the weekend columns of the language are shaded', async ({ page, open }) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  const off = page.locator('.cal-col.off')
  await expect(off).toHaveCount(2)
  await expect(page.locator('.cal-col').nth(5)).toHaveClass(/\boff\b/)
  await expect(page.locator('.cal-col').nth(6)).toHaveClass(/\boff\b/)
  const bg = (n: number) =>
    page
      .locator('.cal-col')
      .nth(n)
      .evaluate((el) => getComputedStyle(el).backgroundImage)
  expect(await bg(5)).not.toBe(await bg(1))
  expect(await bg(5)).toBe(await bg(6))
})

test.describe('another weekend', () => {
  test.use({ locale: 'en-IL' })
  test('WM-CAL-020: Friday and Saturday are the weekend where the locale says so', async ({ page, open }) => {
    await open('#/calendar/week/2027-05-12')
    await ready(page)
    const weekend = await page.evaluate(() => {
      const info = new Intl.Locale('en-IL') as Intl.Locale & { getWeekInfo?: () => { weekend: number[] } }
      return info.getWeekInfo?.().weekend ?? [6, 7]
    })
    const named = await page
      .locator('.cal-col')
      .evaluateAll((cols) => cols.filter((c) => c.classList.contains('off')).map((c) => (c as HTMLElement).dataset.day))
    const wanted = weekend.map(
      (d) => ['2027-05-09', '2027-05-10', '2027-05-11', '2027-05-12', '2027-05-13', '2027-05-14', '2027-05-15'][d % 7],
    )
    expect(named.toSorted()).toEqual(wanted.toSorted())
  })
})

test('WM-CAL-021: working hours are shaded and the grid opens at 8:00', async ({ page, open }) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  for (const [v, columns] of [
    ['Week', 7],
    ['Day', 1],
  ] as const) {
    await view(page, v)
    await expect(page.locator('.cal-col')).toHaveCount(columns)
    await expect.poll(() => page.locator('.cal-scroll').evaluate((el) => el.scrollTop)).toBe(8 * 48)
    const style = await page.locator('.cal-grid').evaluate((el) => ({
      start: el.style.getPropertyValue('--work-start'),
      end: el.style.getPropertyValue('--work-end'),
    }))
    expect(style).toEqual({ start: `${9 * 48}px`, end: `${17 * 48}px` })
  }
  const column = page.locator('.cal-col')
  await expect(column).toHaveCSS('background-image', /linear-gradient/)
  const tint = await column.evaluate((el) => getComputedStyle(el).backgroundImage)
  expect(tint).toContain('432px')
  expect(tint).toContain('816px')
})

test('WM-CAL-022: the zone label and the hour labels', async ({ page, open }) => {
  await page.clock.setFixedTime(new Date('2027-06-16T11:00:00Z'))
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  const zone = page.locator('.cal-head .zone')
  await expect(zone).toHaveText('BST')
  await expect(zone).toHaveAttribute('title', 'Europe/London')
  const labels = await page.locator('.hours .hour-label').allTextContents()
  expect(labels[0]).toBe('')
  expect(labels.slice(1)).toHaveLength(23)
  expect(labels[9]).toMatch(/^0?9(:00)?(\s?[ap]m)?$/i)
  expect(labels[13]).toMatch(/^(13|1)(:00)?(\s?pm)?$/i)
  await page.goto('/webmail/?lang=fr-CA#/calendar/week/2027-05-12')
  await expect(page.locator('.hours .hour-label').nth(9)).toHaveText('9 h')
  await expect(page.locator('.hours .hour-label').nth(13)).toHaveText('13 h')
})

test('WM-CAL-023: the current time line and its label sit at the time and move each minute', async ({ page, open }) => {
  await page.clock.install({ time: new Date('2027-06-16T09:30:00Z') })
  await open('#/calendar/week/2027-06-14')
  await ready(page)
  await expect(page.locator('.cal-col.today .now-line')).toHaveCount(1)
  await page.clock.pauseAt(new Date('2027-06-16T09:30:30Z'))
  await expect(page.locator('.now-label')).toHaveText('10:30')
  await expect(page.locator('.cal-col.today .now-line')).toHaveCSS('top', `${630 * 0.8}px`)
  await page.clock.runFor(60_000)
  await expect(page.locator('.now-label')).toHaveText('10:31')
  await expect(page.locator('.cal-col.today .now-line')).toHaveCSS('top', `${631 * 0.8}px`)
  await expect(page.locator('.now-line')).toHaveCount(1)
})

test('WM-CAL-024: today is marked in the week, the month and the mini month', async ({ page, open }) => {
  await page.clock.setFixedTime(new Date('2027-06-16T11:00:00Z'))
  await open('#/calendar/week/2027-06-16')
  await ready(page)
  await expect(page.locator('.day-head.today')).toHaveCount(1)
  await expect(page.locator('.day-head.today')).toHaveAccessibleName('Wednesday 16 June')
  await expect(page.locator('.cal-col.today')).toHaveAttribute('data-day', '2027-06-16')
  const mini = page.getByRole('region', { name: 'Month' })
  await expect(mini.locator('[aria-current=date]')).toHaveCount(1)
  await expect(mini.locator('[aria-current=date]')).toHaveAccessibleName(/16 June 2027/)
  await page.keyboard.press('m')
  await expect(page.locator('.month-cell.today')).toHaveCount(1)
  await expect(page.locator('.month-cell.today')).toHaveAttribute('data-day', '2027-06-16')
  await page.goto('/webmail/#/calendar/week/2027-05-12')
  await expect(page.locator('.day-head.today, .cal-col.today')).toHaveCount(0)
})

test('WM-CAL-025: a day heading opens that day', async ({ page, open }) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  await page.locator('.cal-head').getByRole('button', { name: 'Monday 10 May' }).click()
  await expect(page).toHaveURL(/#\/calendar\/day\/2027-05-10$/)
  await expect(page.locator('.cal-col')).toHaveCount(1)
})

test('WM-CAL-026: all-day and long events sit in the all-day row, side by side or in lanes', async ({
  page,
  open,
  seed,
}) => {
  const one = unique('Day one')
  const two = unique('Two days')
  const long = unique('Twenty-six hours')
  const timed = unique('Just timed')
  await seed.event({ title: one, start: '2027-05-12', allDay: true })
  await seed.event({ title: two, start: '2027-05-11', allDay: true, duration: 'P2D' })
  await seed.event({ title: long, start: '2027-05-13T20:00', duration: 'PT26H' })
  await seed.event({ title: timed, start: '2027-05-12T09:00' })
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  const bar = (t: string) => page.locator('.cal-allday .event-bar', { hasText: t })
  await expect(page.locator('.cal-allday .event-bar')).toHaveCount(3)
  await expect(page.locator('.cal-col .event-box', { hasText: timed })).toHaveCount(1)
  await expect(bar(timed)).toHaveCount(0)
  const colWidth = (await col(page, '2027-05-12').boundingBox())?.width ?? 0
  const [boxOne, boxTwo, boxLong] = await Promise.all([
    bar(one).boundingBox(),
    bar(two).boundingBox(),
    bar(long).boundingBox(),
  ])
  expect(Math.abs((boxTwo?.width ?? 0) - 2 * colWidth)).toBeLessThan(8)
  expect(Math.abs((boxLong?.width ?? 0) - 2 * colWidth)).toBeLessThan(8)
  expect(Math.abs((boxOne?.width ?? 0) - colWidth)).toBeLessThan(8)
  // the two-day bar covers Tuesday and Wednesday: one day's bar sits in the next lane under it
  expect(boxOne?.y).not.toBe(boxTwo?.y)
  expect((boxOne?.x ?? 0) - (boxTwo?.x ?? 0)).toBeGreaterThan(colWidth - 3)
})

test('WM-CAL-027: overlapping boxes share the width; short boxes are one line; the place shows from 60 minutes', async ({
  page,
  open,
  seed,
}) => {
  const names = [unique('Over a'), unique('Over b'), unique('Over c')]
  for (const n of names) await seed.event({ title: n, start: '2027-05-12T10:00', location: 'Annex' })
  const half = unique('Half hour')
  const threeQuarters = unique('Three quarters')
  const hour = unique('One hour')
  const two = unique('Two hours')
  await seed.event({ title: half, start: '2027-05-12T12:00', duration: 'PT30M', location: 'Annex' })
  await seed.event({ title: threeQuarters, start: '2027-05-12T13:00', duration: 'PT45M', location: 'Annex' })
  await seed.event({ title: hour, start: '2027-05-12T14:00', location: 'Annex' })
  await seed.event({ title: two, start: '2027-05-12T16:00', duration: 'PT2H', location: 'Annex' })
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  const box = (t: string) => col(page, '2027-05-12').locator('.event-box', { hasText: t })
  const colBox = await col(page, '2027-05-12').boundingBox()
  const lefts = new Set<number>()
  for (const n of names) {
    const b = await box(n).boundingBox()
    expect(Math.abs((b?.width ?? 0) - (colBox?.width ?? 0) / 3)).toBeLessThan(6)
    lefts.add(Math.round(b?.x ?? 0))
  }
  expect(lefts.size).toBe(3)
  const full = await box(half).boundingBox()
  expect(Math.abs((full?.width ?? 0) - (colBox?.width ?? 0))).toBeLessThan(6)
  await expect(box(half)).toHaveClass(/\bshort\b/)
  await expect(box(threeQuarters)).not.toHaveClass(/\bshort\b/)
  await expect(box(hour)).not.toHaveClass(/\bshort\b/)
  await expect(box(half).locator('.event-where')).toHaveCount(0)
  await expect(box(threeQuarters).locator('.event-where')).toHaveCount(0)
  await expect(box(hour).locator('.event-where')).toHaveText('Annex')
  await expect(box(two).locator('.event-where')).toHaveText('Annex')
  // a short box is one line: its time and title share a row
  const [time, name] = await Promise.all([
    box(half).locator('.event-time').boundingBox(),
    box(half).locator('.event-title').boundingBox(),
  ])
  expect(Math.abs((time?.y ?? 0) - (name?.y ?? 100))).toBeLessThan(4)
})

test('WM-CAL-028: an event takes the colour of its calendar', async ({ page, open, seed }) => {
  const red = await seed.calendar(unique('Red'), { color: '#c62828' })
  const redName = unique('Red event')
  const redDay = unique('Red day')
  const plain = unique('Plain event')
  await seed.event({ title: redName, start: '2027-05-12T10:00', calendarId: red })
  await seed.event({ title: redDay, start: '2027-05-13', allDay: true, calendarId: red })
  await seed.event({ title: plain, start: '2027-05-12T12:00' })
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  const RED = 'rgb(198, 40, 40)'
  await expect(page.locator('.event-box', { hasText: redName })).toHaveCSS('border-left-color', RED)
  await expect(page.locator('.event-bar', { hasText: redDay })).toHaveCSS('border-left-color', RED)
  const accent = await page
    .locator('.event-box', { hasText: plain })
    .evaluate((el) => getComputedStyle(el).borderLeftColor)
  expect(accent).not.toBe(RED)
  expect(
    await page
      .locator('.event-box', { hasText: plain })
      .evaluate((el) => (el as HTMLElement).style.getPropertyValue('--c')),
  ).toBe('var(--accent)')
  await page.keyboard.press('m')
  expect(
    await page
      .locator('.month-event', { hasText: redName })
      .evaluate((el) => getComputedStyle(el, '::before').backgroundColor),
  ).toBe(RED)
  await page.keyboard.press('a')
  await expect(page.locator('.agenda-event', { hasText: redName }).locator('.dot')).toHaveCSS('background-color', RED)
})

test('WM-CAL-029: a click on an empty slot starts an event at the half hour before it', async ({
  page,
  open,
  seed,
}) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  await col(page, '2027-05-12').click({ position: { x: 20, y: 10 * 48 + 16 } })
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog.getByLabel('Starts')).toHaveValue('2027-05-12')
  await expect(dialog.getByLabel('Start time')).toHaveValue('10:00')
  await expect(dialog.getByLabel('End time')).toHaveValue('11:00')
  const name = unique('Slot event')
  await dialog.getByLabel('Title').fill(name)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(col(page, '2027-05-12').locator('.event-box', { hasText: name })).toHaveAttribute(
    'aria-label',
    /10:00 to 11:00/,
  )
  const [stored] = await storedEvents(ALICE, { text: name })
  expect(Object.keys(stored?.calendarIds ?? {})).toEqual([await seed.defaultCalendar()])
  seed.adopt(stored?.id)
  await col(page, '2027-05-13').click({ position: { x: 20, y: 14 * 48 + 40 } })
  await expect(dialog.getByLabel('Starts')).toHaveValue('2027-05-13')
  await expect(dialog.getByLabel('Start time')).toHaveValue('14:30')
})

test('WM-CAL-030: a click on the all-day cell starts an all-day event on that day', async ({ page, open }) => {
  await open('#/calendar/week/2027-05-12')
  await ready(page)
  await page.getByRole('button', { name: 'New all-day event on Thursday 13 May' }).click()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog.getByLabel('All day')).toBeChecked()
  await expect(dialog.getByLabel('Starts')).toHaveValue('2027-05-13')
})

test('WM-CAL-031: a click on the empty part of a month day starts an event at 9:00; chips and numbers do not', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Chip click')
  await seed.event({ title: name, start: '2027-05-12T15:00' })
  await open('#/calendar/month/2027-05-12')
  await ready(page)
  const cell = page.locator('.month-cell[data-day="2027-05-12"]')
  await cell.locator('.month-event').click()
  await expect(page.getByRole('dialog', { name })).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'New event' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.locator('.month-cell[data-day="2027-05-14"]').click({ position: { x: 6, y: 60 } })
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog.getByLabel('Starts')).toHaveValue('2027-05-14')
  await expect(dialog.getByLabel('Start time')).toHaveValue('09:00')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'Saturday 15 May' }).click()
  await expect(page).toHaveURL(/#\/calendar\/day\/2027-05-15$/)
  await expect(page.getByRole('dialog', { name: 'New event' })).toHaveCount(0)
})

test('WM-CAL-032: the day number of a month cell opens the day', async ({ page, open }) => {
  await open('#/calendar/month/2027-06-01')
  await ready(page)
  await page.getByRole('button', { name: 'Wednesday 16 June' }).click()
  await expect(page).toHaveURL(/#\/calendar\/day\/2027-06-16$/)
  await expect(page.locator('.cal-col')).toHaveCount(1)
})

test('WM-CAL-033: a crowded month day shows four chips and a link to the rest', async ({ page, open, seed }) => {
  for (let i = 0; i < 6; i++)
    await seed.event({ title: unique(`Crowd ${i}`), start: `2027-05-12T${String(8 + i).padStart(2, '0')}:00` })
  await open('#/calendar/month/2027-05-12')
  await ready(page)
  const cell = page.locator('.month-cell[data-day="2027-05-12"]')
  await expect(cell.locator('.month-event')).toHaveCount(4)
  await cell.getByRole('button', { name: '2 more' }).click()
  await expect(page).toHaveURL(/#\/calendar\/day\/2027-05-12$/)
  await expect(page.locator('.cal-col .event-box')).toHaveCount(6)
})

test('WM-CAL-034: a month chip shows time and title; an all-day chip only the title', async ({ page, open, seed }) => {
  const timed = unique('Chip timed')
  const allDay = unique('Chip allday')
  await seed.event({ title: timed, start: '2027-05-12T14:30' })
  await seed.event({ title: allDay, start: '2027-05-12', allDay: true })
  await open('#/calendar/month/2027-05-12')
  await ready(page)
  const cell = page.locator('.month-cell[data-day="2027-05-12"]')
  const chips = cell.locator('.month-event')
  await expect(chips.first()).toHaveClass(/\ballday\b/)
  await expect(chips.first()).toHaveText(allDay)
  await expect(chips.first().locator('.event-time')).toHaveCount(0)
  await expect(chips.nth(1)).not.toHaveClass(/\ballday\b/)
  await expect(chips.nth(1).locator('.event-time')).toHaveText('14:30')
  await expect(chips.nth(1)).toContainText(timed)
})
