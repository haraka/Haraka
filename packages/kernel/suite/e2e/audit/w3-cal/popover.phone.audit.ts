import { box, expect, popover, ready, test, unique } from './a-support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB', serviceWorkers: 'block' })

test('WM-CAL-036: a tap on an event opens its popover on a phone', async ({ page, open, seed }) => {
  const title = unique('Phone tap')
  await seed.event({ title, start: '2028-01-12T10:00' })
  await open('#/calendar/day/2028-01-12')
  await ready(page)
  await box(page, title).tap()
  await expect(popover(page, title)).toBeVisible()
  await expect(popover(page, title).getByRole('button', { name: 'Edit' })).toBeFocused()
})

test('WM-CAL-046: on a phone the popover stays inside the window, in the day and the week view', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Phone edge')
  await seed.event({ title, start: '2028-01-16T10:00' })
  await open('#/calendar/day/2028-01-16')
  await ready(page)
  const view = page.viewportSize()
  if (view === null) throw new Error('no viewport')
  for (const hash of ['#/calendar/day/2028-01-16', '#/calendar/week/2028-01-16']) {
    await page.evaluate((h) => {
      location.hash = h
    }, hash)
    await ready(page)
    await box(page, title).tap()
    const pop = popover(page, title)
    await expect(pop, hash).toBeVisible()
    const p = await pop.boundingBox()
    if (p === null) throw new Error('no popover')
    expect(p.x, hash).toBeGreaterThanOrEqual(0)
    expect(p.x + p.width, hash).toBeLessThanOrEqual(view.width)
    expect(p.y, hash).toBeGreaterThanOrEqual(0)
    expect(p.y + p.height, hash).toBeLessThanOrEqual(view.height)
    await page.keyboard.press('Escape')
    await expect(pop, hash).toHaveCount(0)
  }
})
