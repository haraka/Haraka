import type { Page } from '@playwright/test'
import { ALICE, expect, storedEvents, test, unique } from './support.ts'

const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
const box = (page: Page, name: string) => page.locator(`.event-box[data-event="${name}"]`)
const NEW_YORK = 'America/New_York'

test.describe('browser in London', () => {
  test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

  test('WM-CAL-115: a New York event shows the London time of the same instant, before, between and after the two DST changes', async ({
    page,
    open,
    seed,
  }) => {
    const name = unique('New York weekly')
    await seed.event({
      title: name,
      start: '2030-03-05T09:00',
      zone: NEW_YORK,
      rule: { frequency: 'weekly', count: 5 },
    })
    // US clocks change on 10 March, UK clocks on 31 March: 09:00 in New York is 14:00, 13:00, 13:00, 14:00 in London
    const week = [
      ['2030-03-05', '14:00'],
      ['2030-03-12', '13:00'],
      ['2030-03-26', '13:00'],
      ['2030-04-02', '14:00'],
    ] as const
    await open(`#/calendar/week/${week[0][0]}`)
    await ready(page)
    for (const [day, london] of week) {
      await page.goto(`/webmail/#/calendar/week/${day}`)
      const occurrence = page.locator(`.cal-col[data-day="${day}"] .event-box[data-event="${name}"]`)
      await expect(occurrence.locator('.event-time')).toHaveText(london)
      await expect(occurrence).toHaveAttribute('aria-label', new RegExp(` ${london} to \\d+:00$`))
    }
  })

  test('WM-CAL-115: an evening in New York is the next morning in London: the box sits in the next day column', async ({
    page,
    open,
    seed,
  }) => {
    const name = unique('New York evening')
    await seed.event({ title: name, start: '2030-03-12T21:00', zone: NEW_YORK, duration: 'PT30M' })
    await open('#/calendar/week/2030-03-12')
    await ready(page)
    await expect(page.locator('.cal-col[data-day="2030-03-12"] .event-box', { hasText: name })).toHaveCount(0)
    await expect(
      page.locator(`.cal-col[data-day="2030-03-13"] .event-box[data-event="${name}"] .event-time`),
    ).toHaveText('1:00')
  })

  test('WM-CAL-115: a floating event keeps its clock time on both sides of the UK change', async ({
    page,
    open,
    seed,
  }) => {
    const name = unique('Floating weekly')
    await seed.event({ title: name, start: '2030-03-26T10:00', zone: null, rule: { frequency: 'weekly', count: 2 } })
    await open('#/calendar/week/2030-03-26')
    await ready(page)
    await expect(
      page.locator(`.cal-col[data-day="2030-03-26"] .event-box[data-event="${name}"] .event-time`),
    ).toHaveText('10:00')
    await page.goto('/webmail/#/calendar/week/2030-04-02')
    await expect(
      page.locator(`.cal-col[data-day="2030-04-02"] .event-box[data-event="${name}"] .event-time`),
    ).toHaveText('10:00')
  })

  test('WM-CAL-115: dragging a New York event keeps its zone and moves the same instant', async ({
    page,
    open,
    seed,
  }) => {
    const name = unique('New York drag')
    const id = await seed.event({ title: name, start: '2030-03-12T09:00', zone: NEW_YORK })
    await open('#/calendar/week/2030-03-12')
    await ready(page)
    const event = box(page, name)
    await expect(event.locator('.event-time')).toHaveText('13:00')
    const at = await event.boundingBox()
    if (at === null) throw new Error('the event has no box')
    await page.mouse.move(at.x + at.width / 2, at.y + 10)
    await page.mouse.down()
    await page.mouse.move(at.x + at.width / 2, at.y + 34, { steps: 4 })
    await page.mouse.move(at.x + at.width / 2, at.y + 58, { steps: 4 })
    await page.mouse.up()
    await expect(event.locator('.event-time')).toHaveText('14:00')
    await expect
      .poll(async () => (await storedEvents(ALICE, { text: name })).map((e) => [e.id, e.start, e.timeZone]))
      .toEqual([[id, '2030-03-12T10:00:00', NEW_YORK]])
  })
})

test.describe('browser in Tokyo', () => {
  test.use({ timezoneId: 'Asia/Tokyo', locale: 'en-GB' })

  test('WM-CAL-115: in Tokyo a New York event and a London event show Tokyo times, a floating one its clock time', async ({
    page,
    open,
    seed,
  }) => {
    const york = unique('Tokyo York')
    const london = unique('Tokyo London')
    const floating = unique('Tokyo floating')
    await seed.event({ title: york, start: '2030-03-12T09:00', zone: NEW_YORK })
    await seed.event({ title: london, start: '2030-03-12T09:00', zone: 'Europe/London' })
    await seed.event({ title: floating, start: '2030-03-12T09:00', zone: null })
    await open('#/calendar/week/2030-03-12')
    await ready(page)
    const time = (name: string) =>
      page.locator(`.cal-col[data-day="2030-03-12"] .event-box[data-event="${name}"] .event-time`)
    // 09:00 EDT is 13:00Z and 09:00 GMT is 09:00Z; Tokyo is UTC+9
    await expect(time(york)).toHaveText('22:00')
    await expect(time(london)).toHaveText('18:00')
    await expect(time(floating)).toHaveText('9:00')
    await expect(page.locator('.cal-head .zone')).toHaveAttribute('title', 'Asia/Tokyo')
  })
})

test.describe('browser in New York', () => {
  test.use({ timezoneId: NEW_YORK, locale: 'en-GB' })

  test('WM-CAL-115: a London event moves by an hour in a New York calendar when the UK clocks change', async ({
    page,
    open,
    seed,
  }) => {
    const name = unique('London weekly')
    await seed.event({
      title: name,
      start: '2030-03-26T09:00',
      zone: 'Europe/London',
      rule: { frequency: 'weekly', count: 2 },
    })
    await open('#/calendar/week/2030-03-26')
    await ready(page)
    // 09:00 GMT on 26 March is 05:00 EDT; 09:00 BST on 2 April is 04:00 EDT
    await expect(
      page.locator(`.cal-col[data-day="2030-03-26"] .event-box[data-event="${name}"] .event-time`),
    ).toHaveText('5:00')
    await page.goto('/webmail/#/calendar/week/2030-04-02')
    await expect(
      page.locator(`.cal-col[data-day="2030-04-02"] .event-box[data-event="${name}"] .event-time`),
    ).toHaveText('4:00')
  })
})
