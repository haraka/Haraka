import { box, expect, popover, ready, test, unique } from '../w3-cal/a-support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB', serviceWorkers: 'block' })

test('Part B 16: on a phone a tap on an event, then Duplicate, opens a copy', async ({ page, open, seed }) => {
  const title = unique('Phone twice')
  await seed.event({ title, start: '2028-02-13T10:00' })
  await open('#/calendar/day/2028-02-13')
  await ready(page)
  await box(page, title).tap()
  const pop = popover(page, title)
  const view = page.viewportSize()
  const buttons = await pop.getByRole('button', { name: /^(Edit|Duplicate|Delete)$/ }).all()
  for (const b of buttons) {
    const r = await b.boundingBox()
    expect(r !== null && view !== null && r.x >= 0 && r.x + r.width <= view.width, 'inside the screen').toBe(true)
  }
  await pop.getByRole('button', { name: 'Duplicate' }).tap()
  await expect(page.getByRole('dialog', { name: 'New event' }).getByLabel('Title')).toHaveValue(title)
})
