import { box, expect, inviteAlice, popover, ready, test, unique } from '../w3-cal/a-support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

test('Part B 2: a calendar that failed to load loads once the screen is opened again', async ({
  page,
  open,
  watch,
}) => {
  watch.allow(/ERR_CONNECTION_REFUSED/)
  let down = true
  await page.route('**/jmap/api', async (route) => {
    if (down && (route.request().postData() ?? '').includes('Calendar/get')) return route.abort('connectionrefused')
    await route.fallback()
  })
  await open('#/mail')
  await page.getByRole('tab', { name: 'Calendar' }).click()
  await expect(page.locator('.calendar[data-status=error]')).toBeVisible()
  down = false
  await page.getByRole('tab', { name: 'Mail' }).click()
  await page.getByRole('tab', { name: 'Calendar' }).click()
  await ready(page)
})

test('Part B 13: a Yes, Maybe or No the server refused is not left pressed in the popover', async ({
  page,
  open,
  track,
}) => {
  const title = track(unique('Refused answer'))
  await inviteAlice(title, '2028-02-10T14:00')
  await open('#/calendar/week/2028-02-10')
  await ready(page)
  await box(page, title).click()
  const pop = popover(page, title)
  const maybe = pop.getByRole('button', { name: 'Maybe' })
  await expect(maybe).toHaveAttribute('aria-pressed', 'false')
  await page.route('**/jmap/api', async (route) => {
    if ((route.request().postData() ?? '').includes('CalendarEvent/set'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"type":"urn:ietf:params:jmap:error:serverFail","status":500}',
      })
    await route.fallback()
  })
  await maybe.click()
  await expect(page.getByRole('status')).toBeVisible()
  await expect(maybe).toHaveAttribute('aria-pressed', 'false')
})

test('Part B 16: the popover of an event has Duplicate, so a touch screen has a way to it', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Twice')
  await seed.event({ title, start: '2028-02-11T10:00' })
  await open('#/calendar/week/2028-02-11')
  await ready(page)
  await box(page, title).click()
  await popover(page, title).getByRole('button', { name: 'Duplicate' }).click()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog.getByLabel('Title')).toHaveValue(title)
})

test('Part B 17: the Join button names the meeting provider in French', async ({ page, open, seed }) => {
  const title = unique('Appel')
  await seed.event({ title, start: '2028-02-12T10:00', location: 'https://zoom.us/j/123456789' })
  await open('?lang=fr-CA#/calendar/week/2028-02-12')
  await ready(page)
  await box(page, title).click()
  await expect(popover(page, title).getByRole('link', { name: 'Se joindre à la réunion Zoom' })).toBeVisible()
})
