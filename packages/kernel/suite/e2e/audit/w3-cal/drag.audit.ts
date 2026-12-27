import type { Page } from '@playwright/test'
import { box, dragBy, expect, popover, ready, scope, stored, test, unique } from './a-support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const go = (page: Page, hash: string) =>
  page.evaluate((h) => {
    location.hash = h
  }, hash)
/** The event box on one day of the week view. */
const onDay = (page: Page, day: string, title: string) =>
  page.locator(`.cal-col[data-day="${day}"] .event-box[data-event="${title}"]`)
const HOUR = 48
const weekly = { frequency: 'weekly', count: 4 }
/** Mondays 6, 13, 20 and 27 March 2028 at 10:00. */
const MARCH = ['2028-03-06', '2028-03-13', '2028-03-20', '2028-03-27'] as const

test('WM-CAL-053: dragging an event down moves it in 15-minute steps, saved at once, no dialog', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Drag time')
  await seed.event({ title, start: '2028-03-06T10:00' })
  await open('#/calendar/week/2028-03-06')
  await ready(page)
  await dragBy(page, box(page, title), 0, HOUR)
  await expect(box(page, title)).toHaveAttribute('aria-label', /11:00 to 12:00/)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => (await stored(title))[0]?.start).toBe('2028-03-06T11:00:00')
  await dragBy(page, box(page, title), 0, 20)
  await expect(box(page, title)).toHaveAttribute('aria-label', /11:30 to 12:30/)
  await expect.poll(async () => (await stored(title))[0]?.start).toBe('2028-03-06T11:30:00')
  await dragBy(page, box(page, title), 0, -3 * HOUR)
  await expect(box(page, title)).toHaveAttribute('aria-label', /8:30 to 9:30/)
  await page.reload()
  await ready(page)
  await expect(box(page, title)).toHaveAttribute('aria-label', /8:30 to 9:30/)
  expect((await stored(title))[0]?.start).toBe('2028-03-06T08:30:00')
  expect((await stored(title))[0]?.duration).toBe('PT1H')
})

test('WM-CAL-054: dragging an event one column right moves it to the next day at the same time', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Drag day')
  await seed.event({ title, start: '2028-03-07T10:00' })
  await open('#/calendar/week/2028-03-06')
  await ready(page)
  const column = await page.locator('.cal-col').first().boundingBox()
  if (column === null) throw new Error('no column')
  await dragBy(page, box(page, title), column.width, 0)
  await expect(onDay(page, '2028-03-08', title)).toHaveAttribute('aria-label', /10:00 to 11:00/)
  await expect(onDay(page, '2028-03-07', title)).toHaveCount(0)
  await expect.poll(async () => (await stored(title))[0]?.start).toBe('2028-03-08T10:00:00')
  await dragBy(page, onDay(page, '2028-03-08', title), -column.width, HOUR)
  await expect(onDay(page, '2028-03-07', title)).toHaveAttribute('aria-label', /11:00 to 12:00/)
  await expect.poll(async () => (await stored(title))[0]?.start).toBe('2028-03-07T11:00:00')
})

test('WM-CAL-054: one drag across several columns moves the event that many days', async ({ page, open, seed }) => {
  test.fail(
    true,
    'BUG w3-cal-21: a drag over two or more columns stalls after the first (the box is re-created in the next column and loses the pointer)',
  )
  const title = unique('Drag far')
  await seed.event({ title, start: '2028-03-09T10:00' })
  await open('#/calendar/week/2028-03-06')
  await ready(page)
  const column = await page.locator('.cal-col').first().boundingBox()
  if (column === null) throw new Error('no column')
  await dragBy(page, box(page, title), -3 * column.width, 0)
  await expect.poll(async () => (await stored(title))[0]?.start, { timeout: 3000 }).toBe('2028-03-06T10:00:00')
})

test('WM-CAL-055: a press that moves less than the threshold is a click: the popover opens and nothing moves', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Drag click')
  await seed.event({ title, start: '2028-03-06T10:00' })
  await open('#/calendar/week/2028-03-06')
  await ready(page)
  const b = await box(page, title).boundingBox()
  if (b === null) throw new Error('no box')
  await page.mouse.move(b.x + b.width / 2, b.y + 8)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width / 2, b.y + 11)
  await page.mouse.up()
  await expect(popover(page, title)).toBeVisible()
  await expect(box(page, title)).toHaveAttribute('aria-label', /10:00 to 11:00/)
  expect((await stored(title))[0]?.start).toBe('2028-03-06T10:00:00')
})

const seedSeries = async (
  seed: { event: (s: { title: string; start: string; duration?: string; rule?: object }) => Promise<string> },
  title: string,
) => seed.event({ title, start: '2028-03-06T10:00', duration: 'PT30M', rule: weekly })

/** Drags the second occurrence (Monday 13 March) one hour down and leaves the scope dialog open. */
async function dragSecond(page: Page, title: string): Promise<void> {
  await dragBy(page, onDay(page, MARCH[1], title), 0, HOUR)
}

test('WM-CAL-056: dragging an occurrence of a series asks which events to change', async ({ page, open, seed }) => {
  const title = unique('Drag scope')
  await seedSeries(seed, title)
  await open(`#/calendar/week/${MARCH[1]}`)
  await ready(page)
  await dragSecond(page, title)
  const ask = scope(page, 'Change')
  await expect(ask).toBeVisible()
  await expect(ask.getByRole('button')).toHaveText(['This event', 'This and following events', 'All events', 'Cancel'])
  await expect(ask.getByRole('button', { name: 'This event' })).toBeFocused()
  await ask.getByRole('button', { name: 'Cancel' }).click()
})

test('WM-CAL-057: drag scope "This event" moves only that occurrence', async ({ page, open, seed }) => {
  const title = unique('Drag this')
  await seedSeries(seed, title)
  await open(`#/calendar/week/${MARCH[1]}`)
  await ready(page)
  await dragSecond(page, title)
  await scope(page, 'Change').getByRole('button', { name: 'This event' }).click()
  await expect(onDay(page, MARCH[1], title)).toHaveAttribute('aria-label', /11:00 to 11:30/)
  await expect.poll(async () => (await stored(title)).length).toBe(1)
  const [event] = await stored(title)
  expect(event?.start).toBe('2028-03-06T10:00:00')
  expect(Object.keys(event?.recurrenceOverrides ?? {})).toEqual(['2028-03-13T10:00:00'])
  expect(event?.recurrenceOverrides['2028-03-13T10:00:00'].start).toBe('2028-03-13T11:00:00')
  await go(page, `#/calendar/month/${MARCH[0]}`)
  await ready(page)
  const times = page.locator('.month-event', { hasText: title }).locator('.event-time')
  await expect(times).toHaveText(['10:00', '11:00', '10:00', '10:00'])
})

test('WM-CAL-058: drag scope "This and following events" splits the series', async ({ page, open, seed, track }) => {
  const title = track(unique('Drag following'))
  await seedSeries(seed, title)
  await open(`#/calendar/week/${MARCH[1]}`)
  await ready(page)
  await dragSecond(page, title)
  await scope(page, 'Change').getByRole('button', { name: 'This and following events' }).click()
  await expect(onDay(page, MARCH[1], title)).toHaveAttribute('aria-label', /11:00 to 11:30/)
  await expect.poll(async () => (await stored(title)).length).toBe(2)
  const [before, after] = await stored(title)
  expect(before?.start).toBe('2028-03-06T10:00:00')
  expect(after?.start).toBe('2028-03-13T11:00:00')
  expect(before?.uid).not.toBe(after?.uid)
  expect(before?.recurrenceRule?.until ?? before?.recurrenceRule?.count).toBeTruthy()
  expect(after?.recurrenceRule?.count).toBe(3)
  await go(page, `#/calendar/month/${MARCH[0]}`)
  await ready(page)
  const times = page.locator('.month-event', { hasText: title }).locator('.event-time')
  await expect(times).toHaveText(['10:00', '11:00', '11:00', '11:00'])
})

test('WM-CAL-059: drag scope "All events" shifts the whole series', async ({ page, open, seed }) => {
  const title = unique('Drag all')
  await seedSeries(seed, title)
  await open(`#/calendar/week/${MARCH[1]}`)
  await ready(page)
  await dragSecond(page, title)
  await scope(page, 'Change').getByRole('button', { name: 'All events' }).click()
  await expect(onDay(page, MARCH[1], title)).toHaveAttribute('aria-label', /11:00 to 11:30/)
  await expect.poll(async () => (await stored(title))[0]?.start).toBe('2028-03-06T11:00:00')
  expect(await stored(title)).toHaveLength(1)
  await go(page, `#/calendar/month/${MARCH[0]}`)
  await ready(page)
  await expect(page.locator('.month-event', { hasText: title }).locator('.event-time')).toHaveText([
    '11:00',
    '11:00',
    '11:00',
    '11:00',
  ])
})

test('WM-CAL-060: cancelling the scope dialog, by button or Escape, saves nothing and snaps the event back', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Drag cancel')
  await seedSeries(seed, title)
  await open(`#/calendar/week/${MARCH[1]}`)
  await ready(page)
  const unchanged = async () => {
    await expect(onDay(page, MARCH[1], title)).toHaveAttribute('aria-label', /10:00 to 10:30/)
    const [event] = await stored(title)
    expect(event?.start).toBe('2028-03-06T10:00:00')
    expect(event?.recurrenceOverrides ?? null).toBeNull()
  }
  await dragSecond(page, title)
  await scope(page, 'Change').getByRole('button', { name: 'Cancel' }).click()
  await expect(scope(page, 'Change')).toHaveCount(0)
  await unchanged()
  await dragSecond(page, title)
  await expect(scope(page, 'Change')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(scope(page, 'Change')).toHaveCount(0)
  await unchanged()
})

test('WM-CAL-061: the bottom handle resizes in 15-minute steps with a 15-minute minimum', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Resize')
  await seed.event({ title, start: '2028-03-07T10:00' })
  await open('#/calendar/week/2028-03-06')
  await ready(page)
  await dragBy(page, box(page, title), 0, 24, 'bottom')
  await expect(box(page, title)).toHaveAttribute('aria-label', /10:00 to 11:30/)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => (await stored(title))[0]?.duration).toBe('PT1H30M')
  await dragBy(page, box(page, title), 0, 6, 'bottom')
  await expect(box(page, title)).toHaveAttribute('aria-label', /10:00 to 11:45/)
  await expect.poll(async () => (await stored(title))[0]?.duration).toBe('PT1H45M')
  await dragBy(page, box(page, title), 0, -4 * HOUR, 'bottom')
  await expect(box(page, title)).toHaveAttribute('aria-label', /10:00 to 10:15/)
  await expect.poll(async () => (await stored(title))[0]?.duration).toBe('PT15M')
  expect((await stored(title))[0]?.start).toBe('2028-03-07T10:00:00')
})

test('WM-CAL-061: resizing an occurrence of a series asks the scope', async ({ page, open, seed }) => {
  const title = unique('Resize series')
  await seedSeries(seed, title)
  await open(`#/calendar/week/${MARCH[1]}`)
  await ready(page)
  await dragBy(page, onDay(page, MARCH[1], title), 0, 24, 'bottom')
  const ask = scope(page, 'Change')
  await expect(ask).toBeVisible()
  await ask.getByRole('button', { name: 'This event' }).click()
  await expect(onDay(page, MARCH[1], title)).toHaveAttribute('aria-label', /10:00 to 11:00/)
  await expect(onDay(page, MARCH[0], title)).toHaveCount(0)
  const [event] = await stored(title)
  expect(event?.duration).toBe('PT30M')
  expect(event?.recurrenceOverrides['2028-03-13T10:00:00'].duration).toBe('PT1H')
})

test('WM-CAL-063: a drop the server refuses shows its error and the event comes back', async ({ page, open, seed }) => {
  const title = unique('Drag refused')
  await seed.event({ title, start: '2028-04-03T10:00' })
  await open('#/calendar/week/2028-04-03')
  await ready(page)
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as {
      methodCalls: [string, { accountId: string; update?: object }, string][]
    }
    const set = body.methodCalls.find(([name]) => name === 'CalendarEvent/set')
    if (set === undefined) return route.fallback()
    const [, args, callId] = set
    const [id] = Object.keys(args.update ?? {})
    return route.fulfill({
      json: {
        methodResponses: [
          [
            'CalendarEvent/set',
            {
              accountId: args.accountId,
              oldState: 's',
              newState: 's',
              notUpdated: {
                [id as string]: { type: 'auditRefused', description: 'Refused by the server for the audit' },
              },
            },
            callId,
          ],
        ],
        sessionState: 's',
      },
    })
  })
  await dragBy(page, box(page, title), 0, 2 * HOUR)
  await expect(page.getByRole('status')).toContainText('Refused by the server for the audit')
  await expect(box(page, title)).toHaveAttribute('aria-label', /10:00 to 11:00/)
  expect((await stored(title))[0]?.start).toBe('2028-04-03T10:00:00')
})

test('WM-CAL-065: all-day bars, month chips and agenda rows cannot be dragged; a click opens the popover', async ({
  page,
  open,
  seed,
}) => {
  const bar = unique('Fixed bar')
  const chip = unique('Fixed chip')
  const row = unique('Fixed row')
  await seed.event({ title: bar, start: '2028-04-04', allDay: true })
  await seed.event({ title: chip, start: '2028-04-05T10:00' })
  await seed.event({ title: row, start: '2028-04-06T10:00' })
  const drag = async (title: string, dx: number, dy: number, selector: string) => {
    const target = page.locator(selector).first()
    const b = await target.boundingBox()
    if (b === null) throw new Error(`no ${selector}`)
    await page.mouse.move(b.x + 10, b.y + b.height / 2)
    await page.mouse.down()
    await page.mouse.move(b.x + 10 + dx / 2, b.y + b.height / 2 + dy / 2, { steps: 4 })
    await page.mouse.move(b.x + 10 + dx, b.y + b.height / 2 + dy, { steps: 4 })
    await page.mouse.up()
    await page.keyboard.press('Escape')
    await expect(popover(page, title)).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await target.click()
    await expect(popover(page, title)).toBeVisible()
    await page.keyboard.press('Escape')
  }
  await open('#/calendar/week/2028-04-03')
  await ready(page)
  const day = await page.locator('.cal-col').first().boundingBox()
  await drag(bar, (day?.width ?? 100) * 2, 0, `.event-bar:has-text("${bar}")`)
  expect((await stored(bar))[0]?.start).toBe('2028-04-04T00:00:00')
  await expect(page.locator(`.event-bar:has-text("${bar}")`)).toHaveCount(1)

  await go(page, '#/calendar/month/2028-04-03')
  await ready(page)
  await drag(chip, 150, 80, `.month-event:has-text("${chip}")`)
  expect((await stored(chip))[0]?.start).toBe('2028-04-05T10:00:00')
  await expect(page.locator('.month-cell[data-day="2028-04-05"] .month-event', { hasText: chip })).toHaveCount(1)

  await go(page, '#/calendar/agenda/2028-04-03')
  await ready(page)
  await drag(row, 0, 120, `.agenda-event:has-text("${row}")`)
  expect((await stored(row))[0]?.start).toBe('2028-04-06T10:00:00')
})
