import type { Page } from '@playwright/test'
import { expect, test, unique } from './support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
const NOON = new Date('2027-06-16T11:00:00Z')
const url = (view: string, date: string) => new RegExp(`#/calendar/${view}/${date}$`)

test('WM-CAL-097: t goes to today and keeps the view', async ({ page, open }) => {
  await page.clock.setFixedTime(NOON)
  await open('#/calendar/month/2027-02-03')
  await ready(page)
  await page.keyboard.press('t')
  await expect(page).toHaveURL(url('month', '2027-06-16'))
  await page.keyboard.press('a')
  await page.goto('/webmail/#/calendar/agenda/2027-02-03')
  await page.keyboard.press('t')
  await expect(page).toHaveURL(url('agenda', '2027-06-16'))
})

const START = '2027-05-12'
const STEPS: Record<string, { forward: string[]; back: string[] }> = {
  day: { forward: ['2027-05-13', '2027-05-14', '2027-05-15'], back: ['2027-05-11', '2027-05-10', '2027-05-09'] },
  week: { forward: ['2027-05-19', '2027-05-26', '2027-06-02'], back: ['2027-05-05', '2027-04-28', '2027-04-21'] },
  month: { forward: ['2027-06-12', '2027-07-12', '2027-08-12'], back: ['2027-04-12', '2027-03-12', '2027-02-12'] },
  agenda: { forward: ['2027-06-11', '2027-07-11', '2027-08-10'], back: ['2027-04-12', '2027-03-13', '2027-02-11'] },
}

for (const view of Object.keys(STEPS)) {
  test(`WM-CAL-098: n, j and the right arrow step the ${view} view forward`, async ({ page, open }) => {
    await open(`#/calendar/${view}/${START}`)
    await ready(page)
    const expected = STEPS[view]?.forward ?? []
    for (const [i, key] of ['n', 'j', 'ArrowRight'].entries()) {
      await page.keyboard.press(key)
      await expect(page, `key ${key}`).toHaveURL(url(view, expected[i] as string))
    }
  })

  test(`WM-CAL-099: p, k and the left arrow step the ${view} view back`, async ({ page, open }) => {
    await open(`#/calendar/${view}/${START}`)
    await ready(page)
    const expected = STEPS[view]?.back ?? []
    for (const [i, key] of ['p', 'k', 'ArrowLeft'].entries()) {
      await page.keyboard.press(key)
      await expect(page, `key ${key}`).toHaveURL(url(view, expected[i] as string))
    }
  })
}

const VIEW_KEYS: [string, string[], string][] = [
  ['WM-CAL-100', ['d', '1'], 'day'],
  ['WM-CAL-101', ['w', '2'], 'week'],
  ['WM-CAL-102', ['m', '3'], 'month'],
  ['WM-CAL-103', ['a', '4'], 'agenda'],
]
for (const [id, keys, name] of VIEW_KEYS) {
  test(`${id}: ${keys.join(' and ')} show the ${name} view at the same date`, async ({ page, open }) => {
    const other = name === 'week' ? 'month' : 'week'
    await open(`#/calendar/${other}/${START}`)
    await ready(page)
    for (const key of keys) {
      await page.keyboard.press(other === 'week' ? 'm' : 'w')
      await expect(page).toHaveURL(url(other === 'week' ? 'month' : 'week', START))
      await page.keyboard.press(key)
      await expect(page).toHaveURL(url(name, START))
      const label = name[0]?.toUpperCase() + name.slice(1)
      await expect(page.getByRole('button', { name: label, exact: true })).toHaveAttribute('aria-pressed', 'true')
    }
  })
}

test('WM-CAL-104: c starts a new event at 9:00 of the day shown', async ({ page, open, seed }) => {
  await open(`#/calendar/week/${START}`)
  await ready(page)
  await page.keyboard.press('c')
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog.getByLabel('Starts')).toHaveValue(START)
  await expect(dialog.getByLabel('Start time')).toHaveValue('09:00')
  await expect(dialog.getByLabel('End time')).toHaveValue('10:00')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.goto('/webmail/#/calendar/month/2027-05-20')
  await page.keyboard.press('c')
  await expect(dialog.getByLabel('Starts')).toHaveValue('2027-05-20')
  await expect(dialog.getByLabel('Start time')).toHaveValue('09:00')
  void seed
})

test('WM-CAL-105: Escape closes the popover first, then clears the search', async ({ page, open, seed }) => {
  const name = unique('Escape order')
  await seed.event({ title: name, start: '2027-05-12T10:00' })
  await open(`#/calendar/week/${START}`)
  await ready(page)
  const search = page.getByRole('searchbox', { name: 'Search calendar' })
  await search.fill(name)
  const results = page.getByRole('region', { name: 'Search results' })
  await expect(results).toContainText('1 event matches')
  await results.getByRole('button', { name: new RegExp(name) }).click()
  const popover = page.getByRole('dialog', { name })
  await expect(popover).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(popover).toHaveCount(0)
  await expect(results).toBeVisible()
  await expect(search).toHaveValue(name)
  await search.focus()
  await page.keyboard.press('Escape')
  await expect(results).toHaveCount(0)
  await expect(search).toHaveValue('')
})

test('WM-CAL-106: keys are typed in fields and ignored while a dialog is open', async ({ page, open, seed }) => {
  const name = unique('Series')
  await seed.event({ title: name, start: '2027-05-12T10:00', rule: { frequency: 'weekly' } })
  await open(`#/calendar/week/${START}`)
  await ready(page)
  await page.keyboard.press('c')
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await dialog.getByLabel('Title').focus()
  await page.keyboard.type('nmdw1 c/')
  await expect(dialog.getByLabel('Title')).toHaveValue('nmdw1 c/')
  await expect(page).toHaveURL(url('week', START))
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.locator('.event-box', { hasText: name }).click()
  await page.getByRole('dialog', { name }).getByRole('button', { name: 'Delete' }).click()
  const scope = page.getByRole('dialog', { name: 'Delete a repeating event' })
  await expect(scope).toBeVisible()
  for (const key of ['d', 'm', 'n', 'a', 't']) await page.keyboard.press(key)
  await expect(page).toHaveURL(url('week', START))
  await expect(scope).toBeVisible()
  await scope.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.locator('.event-box', { hasText: name })).toHaveCount(1)
})

test('WM-CAL-107: ? lists the calendar shortcuts', async ({ page, open }) => {
  await open(`#/calendar/week/${START}`)
  await ready(page)
  await page.keyboard.press('?')
  const help = page.getByRole('dialog')
  const section = help.locator('tbody', { has: page.locator('th', { hasText: /^Calendar$/ }) })
  await expect(section).toHaveCount(1)
  const rows = await section
    .locator('tr:has(kbd)')
    .evaluateAll((trs) =>
      trs.map((tr) => [tr.querySelector('kbd')?.textContent, tr.querySelectorAll('td')[1]?.textContent]),
    )
  expect(rows).toEqual([
    ['t', 'Today'],
    ['n / j / →', 'Next day, week or month'],
    ['p / k / ←', 'Previous day, week or month'],
    ['d / 1', 'Day view'],
    ['w / 2', 'Week view'],
    ['m / 3', 'Month view'],
    ['a / 4', 'Agenda'],
    ['c', 'New event'],
    ['/', 'Search calendar'],
    ['Esc', 'Close the open event'],
  ])
})
