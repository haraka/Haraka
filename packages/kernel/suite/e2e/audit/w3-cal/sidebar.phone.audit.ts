import type { Page } from '@playwright/test'
import { ALICE, accountOf, BOB, expect, shareCalendar, storedEvents, test, unique } from './part-b-support.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-GB' })

const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
const drawer = (page: Page) => page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()

test('WM-CAL-076: on a phone the New event button is in the drawer and opens the dialog', async ({ page, open }) => {
  await page.clock.setFixedTime(new Date('2029-03-14T10:20:00Z'))
  await open('#/calendar/week/2029-03-20')
  await ready(page)
  await drawer(page)
  await page.getByRole('button', { name: 'New event', exact: true }).tap()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog.getByLabel('Starts', { exact: true })).toHaveValue('2029-03-14')
  await expect(dialog.getByLabel('Start time')).toHaveValue('11:00')
})

test('WM-CAL-078: on a phone a tap on a calendar row reaches its rename and delete buttons', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Phone rows')
  await seed.calendar(name)
  await open('#/calendar/week/2029-01-10')
  await ready(page)
  await drawer(page)
  const row = page.locator(`.cal-item[data-calendar="${name}"]`)
  await expect(row.getByRole('checkbox', { name })).toBeVisible()
  const label = row.locator('.name')
  let x: number | undefined
  // the drawer slides in: a tap lands where the label is once it stops
  await expect
    .poll(async () => {
      const was = x
      x = (await label.boundingBox())?.x
      return x === was
    })
    .toBe(true)
  const at = await label.boundingBox()
  if (at === null) throw new Error('no label')
  await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2)
  await expect(row.getByRole('button', { name: `Rename ${name}` })).toBeVisible()
  await expect(row.getByRole('button', { name: `Delete ${name}` })).toBeVisible()
})

test('WM-CAL-079: on a phone a tap on the checkbox hides and shows a calendar', async ({ page, open, seed }) => {
  const name = unique('Phone hide')
  const title = unique('Phone hidden event')
  const id = await seed.calendar(name)
  await seed.event({ title, start: '2029-01-10T10:00', calendarId: id })
  await open('#/calendar/week/2029-01-10')
  await ready(page)
  const box = page.locator(`.event-box[data-event="${title}"]`)
  await expect(box).toHaveCount(1)
  await drawer(page)
  const check = page.locator(`.cal-item[data-calendar="${name}"]`).getByRole('checkbox', { name })
  await check.setChecked(false)
  await expect(box).toHaveCount(0)
  await check.setChecked(true)
  await expect(box).toHaveCount(1)
})

const drawerIsOpen = (page: Page) => expect(page.locator('.app.nav-open'))

/** Alice's calendar `name` shared read-only with bob, who opens it from the drawer. */
async function bobOpensShared(page: Page, name: string): Promise<void> {
  await page.clock.setFixedTime(new Date('2029-02-14T11:00:00Z'))
  await page.getByRole('region', { name: ALICE.username }).getByRole('button', { name }).tap()
  await expect(page).toHaveURL(new RegExp(`#/account/${await accountOf(ALICE)}/calendar/week`))
}

test('WM-CAL-095: on a phone bob opens the shared calendar from the drawer; it lists her events and has no New event', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Phone shared')
  const title = unique('Phone alice event')
  const id = await seed.calendar(name)
  await seed.event({ title, start: '2029-02-14T10:00', calendarId: id })
  await shareCalendar(ALICE, id, BOB, 'read')
  await page.clock.setFixedTime(new Date('2029-02-14T11:00:00Z'))
  await open('#/calendar', BOB)
  await ready(page)
  await drawer(page)
  await bobOpensShared(page, name)
  await ready(page)
  await expect(page.locator(`.event-box[data-event="${title}"]`)).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'New event', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'My calendars' })).toBeVisible()
  expect(await storedEvents(ALICE, { text: title })).toHaveLength(1)
})

test('WM-CAL-095: on a phone the drawer closes once a shared calendar is chosen', async ({
  page,
  open,
  seed,
}, info) => {
  test.fail(
    true,
    'BUG w3-cal-40: the drawer stays open over the shared calendar the user just chose (and My calendars)',
  )
  const name = unique('Phone drawer')
  const id = await seed.calendar(name)
  await shareCalendar(ALICE, id, BOB, 'read')
  await open('#/calendar', BOB)
  await ready(page)
  await drawer(page)
  await bobOpensShared(page, name)
  await page.screenshot({ path: info.outputPath(`w3-cal-40-${info.project.name}.png`) })
  await drawerIsOpen(page).toHaveCount(0)
})
