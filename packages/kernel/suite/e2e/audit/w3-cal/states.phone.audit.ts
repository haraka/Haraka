import type { Page } from '@playwright/test'
import { Finger } from '../../webmail/touch.ts'
import { expect, storedEvents, test, unique, ALICE } from './support.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-GB' })

const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
const TAP = 44
const VIEWS = ['day', 'week', 'month', 'agenda'] as const

test('WM-CAL-064: on a phone the event box takes no scroll gesture: the touch drag moves it, an empty column still scrolls the grid', async ({
  page,
  open,
  seed,
  browserName,
}) => {
  const name = unique('Touch drag')
  await seed.event({ title: name, start: '2030-06-12T10:00' })
  await open('#/calendar/day/2030-06-12')
  await ready(page)
  const event = page.locator(`.event-box[data-event="${name}"]`)
  await expect(event).toBeVisible()
  await expect(event).toHaveCSS('touch-action', 'none')
  await expect(page.locator('.cal-scroll')).toHaveCSS('touch-action', 'pan-y pinch-zoom')

  test.skip(
    browserName !== 'chromium',
    'Playwright WebKit cannot make a real touch: synthetic touch events do not reach the pointer handlers that drag an event',
  )
  const scroller = page.locator('.cal-scroll')
  const top = () => scroller.evaluate((el) => el.scrollTop)
  const before = await top()
  const at = await event.boundingBox()
  if (at === null) throw new Error('no box')
  const finger = await Finger.down(page, browserName, { x: at.x + at.width / 2, y: at.y + 10 })
  await finger.drag(0, 48, 200)
  await finger.up()
  await expect(event.locator('.event-time')).toHaveText('11:00')
  expect(await top(), 'the grid stayed where it was').toBe(before)
  await expect
    .poll(async () => (await storedEvents(ALICE, { text: name })).map((e) => [e.start, e.timeZone]))
    .toEqual([['2030-06-12T11:00:00', 'Europe/London']])

  const empty = await page.locator('.cal-col').boundingBox()
  if (empty === null) throw new Error('no column')
  const swipe = await Finger.down(page, browserName, { x: empty.x + 6, y: empty.y + 600 })
  await swipe.drag(0, -200, 200)
  await swipe.up()
  await expect.poll(top).toBeGreaterThan(before)
})

for (const view of VIEWS) {
  test(`WM-CAL-108: ${view} view fits the phone: nothing scrolls sideways, every control is 44 px, week heads stack weekday over date`, async ({
    page,
    open,
  }) => {
    await open(`#/calendar/${view}/2030-06-12`)
    await ready(page)
    const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: innerWidth }))
    expect(width.scroll).toBeLessThanOrEqual(width.inner)
    const bar = page.locator('.cal-toolbar')
    const controls = [
      ...['Day', 'Week', 'Month', 'Agenda'].map((v) => bar.getByRole('button', { name: v, exact: true })),
      bar.getByRole('button', { name: 'Options' }),
      bar.getByRole('button', { name: 'Previous' }),
      bar.getByRole('button', { name: 'Today' }),
      bar.getByRole('button', { name: 'Next' }),
    ]
    for (const control of controls) {
      await expect(control).toBeInViewport({ ratio: 1 })
      const box = await control.boundingBox()
      expect(Math.min(box?.width ?? 0, box?.height ?? 0), `${control}`).toBeGreaterThanOrEqual(TAP)
    }
    if (view === 'week') {
      const head = page.locator('.day-head').first()
      const parts = await head.evaluate((el) => {
        const [day, date] = [el.querySelector('span'), el.querySelector('strong')]
        return { dayTop: day?.getBoundingClientRect().top ?? 0, dateTop: date?.getBoundingClientRect().top ?? 0 }
      })
      expect(parts.dayTop, 'the weekday is above the date').toBeLessThan(parts.dateTop)
      await expect(page.locator('.day-head')).toHaveCount(7)
    }
  })
}

test('WM-CAL-111: a swipe over the grid never changes the period: left does nothing, right opens the drawer', async ({
  page,
  open,
  browserName,
}) => {
  await open('#/calendar/week/2030-06-12')
  await ready(page)
  const title = page.locator('.cal-title')
  const heading = (await title.textContent()) ?? ''
  const url = page.url()
  const swipe = (x: number, dx: number) => Finger.swipe(page, browserName, { x, y: 500 }, dx, 0, 180, 4)
  const unchanged = async () => {
    expect(page.url()).toBe(url)
    await expect(title).toHaveText(heading)
  }
  await swipe(300, -200)
  await expect(page.locator('.nav-open')).toHaveCount(0)
  await unchanged()
  await swipe(100, 200)
  await expect(page.locator('.nav-open')).toHaveCount(1)
  await unchanged()
  await swipe(300, -200)
  await expect(page.locator('.nav-open')).toHaveCount(0)
  await unchanged()
})
