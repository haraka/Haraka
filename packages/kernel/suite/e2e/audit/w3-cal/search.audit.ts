import type { Page } from '@playwright/test'
import { expect, popover, ready, stored, test, unique } from './a-support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const searchbox = (page: Page) => page.getByRole('searchbox', { name: 'Search calendar' })
const results = (page: Page) => page.getByRole('region', { name: 'Search results' })
/** A word no other event holds, so the count of matches is the test's own. */
const word = () => `zq${unique('w').slice(2).replace(' ', '')}`

test('WM-CAL-068: the key / focuses the calendar search box', async ({ page, open }) => {
  await open('#/calendar/week/2028-05-08')
  await ready(page)
  await expect(searchbox(page)).not.toBeFocused()
  await page.keyboard.press('/')
  await expect(searchbox(page)).toBeFocused()
  await page.keyboard.type('n')
  await expect(searchbox(page)).toHaveValue('n')
  await page.keyboard.press('Escape')
  await expect(searchbox(page)).toHaveValue('')
})

test('WM-CAL-069: the search runs as you type or on Enter and counts the matches', async ({ page, open, seed }) => {
  const w = word()
  await seed.event({ title: `${w} planning`, start: '2028-05-09T10:00' })
  await seed.event({ title: `${w} review`, start: '2028-05-10T10:00' })
  await open('#/calendar/week/2028-05-08')
  await ready(page)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/api', async (route) => {
    if (
      !(route.request().postData() ?? '').includes('"CalendarEvent/query"') ||
      !(route.request().postData() ?? '').includes('"text"')
    )
      return route.fallback()
    await held
    return route.fallback()
  })
  await page.keyboard.press('/')
  await page.keyboard.type(`${w} p`, { delay: 30 })
  await expect(results(page)).toBeVisible()
  await expect(page.locator('.cal-grid')).toHaveCount(0)
  await expect(results(page).getByRole('heading')).toHaveText('Searching…')
  release()
  await expect(results(page).getByRole('heading')).toHaveText(`1 event matches “${w} p”`)
  await expect(results(page).getByRole('button')).toHaveCount(1)
  await searchbox(page).fill(w)
  await searchbox(page).press('Enter')
  await expect(results(page).getByRole('heading')).toHaveText(`2 events match “${w}”`)
  await expect(results(page).getByRole('button')).toHaveCount(2)
})

test('WM-CAL-070: a result row shows the dot, the date and time, the title, the location and "repeats"', async ({
  page,
  open,
  seed,
}) => {
  const w = word()
  await seed.event({ title: `${w} timed`, start: '2028-05-09T10:00', location: 'Room 12' })
  await seed.event({ title: `${w} allday`, start: '2028-05-10', allDay: true })
  await seed.event({ title: `${w} series`, start: '2028-05-11T09:30', rule: { frequency: 'weekly', count: 3 } })
  await open('#/calendar/week/2028-05-08')
  await ready(page)
  await searchbox(page).fill(w)
  await searchbox(page).press('Enter')
  await expect(results(page).getByRole('heading')).toHaveText(`3 events match “${w}”`)
  const row = (name: string) => results(page).getByRole('button', { name: new RegExp(name) })
  const timed = row('timed')
  await expect(timed.locator('.dot')).toBeVisible()
  await expect(timed.locator('.agenda-time')).toHaveText(/^Tue,? 9 May 2028,? 10:00$/)
  await expect(timed.locator('.event-title')).toHaveText(`${w} timed`)
  await expect(timed).toContainText('Room 12')
  await expect(timed).not.toContainText('repeats')
  await expect(row('allday').locator('.agenda-time')).toHaveText(/^Wed,? 10 May 2028$/)
  await expect(row('series').locator('.agenda-time')).toHaveText(/^Thu,? 11 May 2028,? 0?9:30$/)
  await expect(row('series')).toContainText('repeats')
  await expect(results(page).getByRole('button')).toHaveText([/timed/, /allday/, /series/])
})

test('WM-CAL-071: a search without a match says so', async ({ page, open }) => {
  const q = `${word()} nothing`
  await open('#/calendar/week/2028-05-08')
  await ready(page)
  await searchbox(page).fill(q)
  await searchbox(page).press('Enter')
  await expect(results(page).getByRole('heading')).toHaveText(`No events match “${q}”`)
  await expect(results(page).getByRole('button')).toHaveCount(0)
})

test('WM-CAL-072: a click on a result opens its popover and a right click its event menu', async ({
  page,
  open,
  seed,
}) => {
  const w = word()
  const title = `${w} finder`
  await seed.event({ title, start: '2028-05-09T10:00', location: 'Room 3' })
  await open('#/calendar/week/2028-05-08')
  await ready(page)
  await searchbox(page).fill(w)
  await searchbox(page).press('Enter')
  const hit = results(page).getByRole('button', { name: new RegExp(title) })
  await hit.click()
  await expect(popover(page, title)).toBeVisible()
  await expect(popover(page, title)).toContainText('Room 3')
  await page.keyboard.press('Escape')
  await expect(popover(page, title)).toHaveCount(0)
  await hit.click({ button: 'right' })
  const menu = page.getByRole('menu', { name: title, exact: true })
  await expect(menu.getByRole('menuitem')).toHaveText([/^Edit/, 'Duplicate', 'Delete…'])
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Edit event' }).getByLabel('Title')).toHaveValue(title)
  await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Cancel' }).click()
})

test('WM-CAL-073: Escape in the search box empties it and brings the grid back', async ({ page, open, seed }) => {
  const w = word()
  await seed.event({ title: `${w} clear`, start: '2028-05-09T10:00' })
  await open('#/calendar/week/2028-05-08')
  await ready(page)
  await searchbox(page).fill(w)
  await searchbox(page).press('Enter')
  await expect(results(page)).toBeVisible()
  await expect(page.locator('.cal-grid')).toHaveCount(0)
  await searchbox(page).press('Escape')
  await expect(searchbox(page)).toHaveValue('')
  await expect(results(page)).toHaveCount(0)
  await expect(page.locator('.cal-grid')).toBeVisible()
  await expect(page.locator(`.event-box[data-event="${w} clear"]`)).toHaveCount(1)
})

test('WM-CAL-074: the search also lists the events of a hidden calendar', async ({ page, open, seed }) => {
  const w = word()
  const calendarId = await seed.calendar(unique('Hidden cal'), { isVisible: false })
  await seed.event({ title: `${w} hidden`, start: '2028-05-09T10:00', calendarId })
  await open('#/calendar/week/2028-05-08')
  await ready(page)
  await expect(page.locator(`.event-box[data-event="${w} hidden"]`)).toHaveCount(0)
  await searchbox(page).fill(w)
  await searchbox(page).press('Enter')
  await expect(results(page).getByRole('heading')).toHaveText(`1 event matches “${w}”`)
  await expect(results(page).getByRole('button', { name: new RegExp(`${w} hidden`) })).toBeVisible()
})

test('WM-CAL-075: the search text survives a visit to Mail', async ({ page, open, seed }) => {
  const w = word()
  await seed.event({ title: `${w} stays`, start: '2028-05-09T10:00' })
  await open('#/calendar/week/2028-05-08')
  await ready(page)
  await searchbox(page).fill(w)
  await searchbox(page).press('Enter')
  await expect(results(page).getByRole('heading')).toHaveText(`1 event matches “${w}”`)
  await page.getByRole('tab', { name: 'Mail' }).click()
  await expect(page.getByRole('searchbox', { name: /mail/i })).toHaveValue('')
  await page.getByRole('tab', { name: 'Calendar' }).click()
  await ready(page)
  await expect(searchbox(page)).toHaveValue(w)
  await expect(results(page).getByRole('heading')).toHaveText(`1 event matches “${w}”`)
  expect(await stored(`${w} stays`)).toHaveLength(1)
})
