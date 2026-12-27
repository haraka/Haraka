import type { Locator, Page } from '@playwright/test'
import { answerConfirm, answerText } from '../../webmail/dialog.ts'
import {
  ALICE,
  BOB,
  calendarNamed,
  calendarsOf,
  expect,
  jmap,
  showAllCalendars,
  storedEvents,
  test,
  unique,
  accountOf,
} from './part-b-support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
const side = (page: Page) => page.locator('.calendar-list')
const row = (page: Page, name: string): Locator => side(page).locator(`.cal-item[data-calendar="${name}"]`)
const menuItem = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
const eventDialog = (page: Page) => page.getByRole('dialog', { name: 'New event' })

test('WM-CAL-076: the New event button starts at the next full hour from now; Options and c start at 09:00 of the shown day', async ({
  page,
  open,
}) => {
  await page.clock.setFixedTime(new Date('2029-03-14T10:20:00Z'))
  await open('#/calendar/week/2029-03-20')
  await ready(page)
  const defaultId = ((await calendarsOf(ALICE)).find((c) => c.isDefault) as { id: string }).id

  const button = page.getByRole('button', { name: 'New event', exact: true })
  await expect(button).toHaveAttribute('title', 'New event (c)')
  await button.click()
  const dialog = eventDialog(page)
  await expect(dialog.getByLabel('Calendar')).toHaveValue(defaultId)
  await expect(dialog.getByLabel('Starts', { exact: true })).toHaveValue('2029-03-14')
  await expect(dialog.getByLabel('Start time')).toHaveValue('11:00')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()

  await page.getByRole('button', { name: 'Options' }).click()
  await menuItem(page, 'New event').click()
  await expect(dialog.getByLabel('Starts', { exact: true })).toHaveValue('2029-03-20')
  await expect(dialog.getByLabel('Start time')).toHaveValue('09:00')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()

  await page.keyboard.press('c')
  await expect(dialog.getByLabel('Starts', { exact: true })).toHaveValue('2029-03-20')
  await expect(dialog.getByLabel('Start time')).toHaveValue('09:00')
})

test('WM-CAL-078: the calendar list has one row per calendar, by order then name, with its controls', async ({
  page,
  open,
  seed,
}) => {
  const tag = unique('Rows')
  const [b, a, last] = [`${tag} b`, `${tag} a`, `${tag} 0 last by order`]
  await seed.calendar(b)
  await seed.calendar(a)
  await seed.calendar(last, { sortOrder: 5 })
  await open('#/calendar/week/2029-01-10')
  await ready(page)
  await expect(side(page).getByRole('heading', { name: 'Calendars' })).toBeVisible()
  const names = await side(page)
    .locator('.cal-item')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-calendar')))
  expect(names.filter((n) => n?.startsWith(tag))).toEqual([a, b, last])
  expect(names.at(-1)).toBe(last)
  for (const name of [a, b, last]) {
    const r = row(page, name)
    await expect(r).toHaveCount(1)
    await expect(r.getByRole('checkbox', { name })).toBeChecked()
    await expect(r.locator('input[type=color]')).toHaveAccessibleName(`Colour of ${name}`)
    await r.hover()
    await expect(r.getByRole('button', { name: `Rename ${name}` })).toHaveCount(1)
    await expect(r.getByRole('button', { name: `Delete ${name}` })).toHaveCount(1)
    await expect(r.getByRole('button', { name: `Share ${name}` })).toHaveCount(1)
  }
  const defaultName = ((await calendarsOf(ALICE)).find((c) => c.isDefault) as { name: string }).name
  await row(page, defaultName).hover()
  await expect(row(page, defaultName).getByRole('button', { name: `Rename ${defaultName}` })).toHaveCount(1)
  await expect(row(page, defaultName).getByRole('button', { name: `Delete ${defaultName}` })).toHaveCount(0)
})

test('WM-CAL-079: hiding a calendar removes its events from every view and is stored; showing brings them back', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Hide')
  const title = unique('Hidden event')
  const id = await seed.calendar(name)
  await seed.event({ title, start: '2029-01-10T10:00', calendarId: id })
  await open('#/calendar/week/2029-01-10')
  await ready(page)
  const box = page.locator(`.event-box[data-event="${title}"]`)
  await expect(box).toHaveCount(1)
  await row(page, name).getByRole('checkbox', { name }).uncheck()
  await expect(box).toHaveCount(0)
  await expect.poll(async () => (await calendarNamed(ALICE, name))?.isVisible).toBe(false)
  await page.reload()
  await ready(page)
  await expect(row(page, name).getByRole('checkbox', { name })).not.toBeChecked()
  await expect(box).toHaveCount(0)
  await page.getByRole('button', { name: 'Month', exact: true }).click()
  await expect(page.locator('.month-cell').first()).toBeVisible()
  await expect(page.locator('.month-event', { hasText: title })).toHaveCount(0)
  await row(page, name).getByRole('checkbox', { name }).check()
  await expect(page.locator('.month-event', { hasText: title })).toHaveCount(1)
  await expect.poll(async () => (await calendarNamed(ALICE, name))?.isVisible).toBe(true)
})

test('WM-CAL-080: the colour swatch recolours the events and is stored', async ({ page, open, seed }) => {
  const name = unique('Colour')
  const title = unique('Coloured event')
  const id = await seed.calendar(name, { color: '#2f6fde' })
  await seed.event({ title, start: '2029-01-11T10:00', calendarId: id })
  await open('#/calendar/week/2029-01-11')
  await ready(page)
  const box = page.locator(`.event-box[data-event="${title}"]`)
  const colourOfBox = () => box.evaluate((el) => getComputedStyle(el).getPropertyValue('--c').trim())
  await expect.poll(colourOfBox).toBe('#2f6fde')
  await row(page, name).locator('input[type=color]').fill('#ad1457')
  await expect.poll(colourOfBox).toBe('#ad1457')
  await expect.poll(async () => (await calendarNamed(ALICE, name))?.color).toBe('#ad1457')
  await page.reload()
  await ready(page)
  await expect(row(page, name).locator('input[type=color]')).toHaveValue('#ad1457')
})

/** Calendars a test made through the UI are gone from the server when it ends, pass or fail. */
async function dropByName(...names: string[]): Promise<void> {
  const ids = (await calendarsOf(ALICE)).filter((c) => names.includes(c.name)).map((c) => c.id)
  if (ids.length === 0) return
  await jmap(ALICE, [
    ['Calendar/set', { accountId: await accountOf(ALICE), destroy: ids, onDestroyRemoveEvents: true }, 'c'],
  ])
}

const PALETTE = ['#2f6fde', '#2e7d32', '#c62828', '#ef6c00', '#6a1b9a', '#00838f', '#ad1457', '#5d4037']

test('WM-CAL-081: New calendar asks for a name and adds a visible calendar in the next palette colour', async ({
  page,
  open,
}) => {
  const name = unique('Made in the UI')
  try {
    await open('#/calendar/week/2029-01-12')
    await ready(page)
    const before = (await calendarsOf(ALICE)).length
    await side(page).getByRole('button', { name: 'New calendar' }).click()
    await expect(page.getByRole('dialog', { name: 'New calendar' }).getByLabel('Calendar name')).toBeVisible()
    await answerText(page, name, 'Create')
    await expect(row(page, name)).toBeVisible()
    await expect(row(page, name).getByRole('checkbox', { name })).toBeChecked()
    await expect(row(page, name).locator('input[type=color]')).toHaveValue(PALETTE[before % PALETTE.length] as string)
    const stored = await calendarNamed(ALICE, name)
    expect(stored).toMatchObject({ isVisible: true, color: PALETTE[before % PALETTE.length] })
    await page.keyboard.press('c')
    await expect(eventDialog(page).getByLabel('Calendar').getByRole('option', { name })).toHaveCount(1)
  } finally {
    await dropByName(name)
  }
})

test('WM-CAL-082: the pencil renames a calendar; an empty or unchanged name does nothing', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Old name')
  const renamed = unique('New name')
  await seed.calendar(name)
  await open('#/calendar/week/2029-01-12')
  await ready(page)
  await row(page, name).hover()
  await row(page, name)
    .getByRole('button', { name: `Rename ${name}` })
    .click()
  const ask = page.getByRole('dialog', { name: `Rename ${name}` })
  await expect(ask.getByLabel('Calendar name')).toHaveValue(name)
  const revisions = async () =>
    (
      await jmap(ALICE, [['Calendar/get', { accountId: await accountOf(ALICE), ids: null, properties: ['name'] }, 'c']])
    )[0]?.state
  const state = await revisions()
  await answerText(page, name, 'Rename')
  await expect(ask).toBeHidden()
  await row(page, name).hover()
  await row(page, name)
    .getByRole('button', { name: `Rename ${name}` })
    .click()
  await ask.getByRole('textbox').fill('   ')
  await expect(ask.getByRole('button', { name: 'Rename', exact: true })).toBeDisabled()
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(ask).toBeHidden()
  await expect(row(page, name)).toHaveCount(1)
  expect(await revisions()).toBe(state)
  await row(page, name).hover()
  await row(page, name)
    .getByRole('button', { name: `Rename ${name}` })
    .click()
  await answerText(page, renamed, 'Rename')
  await expect(row(page, renamed)).toHaveCount(1)
  await expect(row(page, name)).toHaveCount(0)
  expect((await calendarNamed(ALICE, renamed))?.id).toBeTruthy()
  expect(await calendarNamed(ALICE, name)).toBeUndefined()
})

test('WM-CAL-083: the cross deletes a calendar with its events after a confirmation; the default has no cross', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Doomed')
  const title = unique('Doomed event')
  const id = await seed.calendar(name)
  await seed.event({ title, start: '2029-01-13T10:00', calendarId: id })
  await open('#/calendar/week/2029-01-13')
  await ready(page)
  const box = page.locator(`.event-box[data-event="${title}"]`)
  await expect(box).toHaveCount(1)
  expect(await storedEvents(ALICE, { text: title })).toHaveLength(1)
  await row(page, name).hover()
  await row(page, name)
    .getByRole('button', { name: `Delete ${name}` })
    .click()
  const sure = page.getByRole('dialog', { name: `Delete ${name}` })
  await expect(sure).toContainText(`Delete the calendar "${name}" and all its events?`)
  await sure.getByRole('button', { name: 'Cancel' }).click()
  await expect(row(page, name)).toHaveCount(1)
  await row(page, name).hover()
  await row(page, name)
    .getByRole('button', { name: `Delete ${name}` })
    .click()
  await answerConfirm(page, 'Delete')
  await expect(row(page, name)).toHaveCount(0)
  await expect(box).toHaveCount(0)
  expect(await calendarNamed(ALICE, name)).toBeUndefined()
  expect(await storedEvents(ALICE, { text: title })).toEqual([])
  const defaultName = ((await calendarsOf(ALICE)).find((c) => c.isDefault) as { name: string }).name
  await row(page, defaultName).hover()
  await expect(row(page, defaultName).getByRole('button', { name: `Delete ${defaultName}` })).toHaveCount(0)
})

test('WM-CAL-084: the calendar menu starts a new event in that calendar', async ({ page, open, seed }) => {
  const name = unique('Menu new')
  const id = await seed.calendar(name)
  await open('#/calendar/week/2029-01-15')
  await ready(page)
  await row(page, name).click({ button: 'right' })
  await menuItem(page, 'New event').click()
  await expect(eventDialog(page).getByLabel('Calendar')).toHaveValue(id)
})

test('WM-CAL-084: the menu of a calendar the user may not write has no New event', async ({ page, open, seed }) => {
  const name = unique('Menu no new')
  await seed.calendar(name)
  // alice's own list never holds a read-only calendar, so the server's rights answer is rewritten in the page
  await page.route('**/jmap/api', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    for (const [method, args] of body.methodResponses as [string, { list?: { name: string; myRights?: object }[] }][]) {
      if (method !== 'Calendar/get') continue
      for (const c of args.list ?? []) if (c.name === name) c.myRights = { ...c.myRights, mayWriteAll: false }
    }
    await route.fulfill({ response, json: body })
  })
  await open('#/calendar/week/2029-01-15')
  await ready(page)
  await row(page, name).click({ button: 'right' })
  await expect(menuItem(page, 'Rename…')).toBeVisible()
  await expect(menuItem(page, 'New event')).toHaveCount(0)
})

test('WM-CAL-085: Show only this calendar hides the others; Show all calendars brings them back and is then disabled', async ({
  page,
  open,
  bobSeed,
}) => {
  const [one, two] = [unique('Only'), unique('Other')]
  const oneId = await bobSeed.calendar(one)
  const twoId = await bobSeed.calendar(two)
  try {
    await open('#/calendar/week/2029-01-16', BOB)
    await ready(page)
    const boxes = side(page).getByRole('checkbox')
    await expect(boxes.first()).toBeChecked()
    await row(page, one).click({ button: 'right' })
    await expect(menuItem(page, 'Show all calendars')).toBeDisabled()
    await menuItem(page, 'Show only this calendar').click()
    await expect(row(page, one).getByRole('checkbox')).toBeChecked()
    await expect(side(page).getByRole('checkbox', { checked: true })).toHaveCount(1)
    await expect.poll(async () => (await calendarsOf(BOB)).filter((c) => c.isVisible).map((c) => c.id)).toEqual([oneId])
    await row(page, two).click({ button: 'right' })
    await expect(menuItem(page, 'Show all calendars')).toBeEnabled()
    await menuItem(page, 'Show all calendars').click()
    await expect(side(page).getByRole('checkbox', { checked: false })).toHaveCount(0)
    await expect.poll(async () => (await calendarsOf(BOB)).every((c) => c.isVisible)).toBe(true)
    await row(page, two).click({ button: 'right' })
    await expect(menuItem(page, 'Show all calendars')).toBeDisabled()
    await page.keyboard.press('Escape')
    expect(twoId).toBeTruthy()
  } finally {
    await showAllCalendars(BOB)
  }
})

test('WM-CAL-087: the Colour submenu has eight named colours, checks the current one and sets the swatch', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Palette')
  await seed.calendar(name, { color: '#2e7d32' })
  await open('#/calendar/week/2029-01-17')
  await ready(page)
  await row(page, name).click({ button: 'right' })
  await menuItem(page, 'Colour').hover()
  const colours = page.getByRole('menu', { name: 'Colour' })
  const names = ['Blue', 'Green', 'Red', 'Orange', 'Purple', 'Teal', 'Pink', 'Brown']
  await expect(colours.getByRole('menuitemcheckbox')).toHaveText(names.map((n) => new RegExp(`${n}$`)))
  await expect(colours.getByRole('menuitemcheckbox', { checked: true })).toHaveCount(1)
  await expect(colours.getByRole('menuitemcheckbox', { name: 'Green' })).toHaveAttribute('aria-checked', 'true')
  await colours.getByRole('menuitemcheckbox', { name: 'Teal' }).click()
  await expect(row(page, name).locator('input[type=color]')).toHaveValue('#00838f')
  await expect.poll(async () => (await calendarNamed(ALICE, name))?.color).toBe('#00838f')
})

test('WM-CAL-088: Rename… in the calendar menu asks the same question as the pencil', async ({ page, open, seed }) => {
  const name = unique('Menu rename')
  const renamed = unique('Menu renamed')
  await seed.calendar(name)
  await open('#/calendar/week/2029-01-18')
  await ready(page)
  await row(page, name).click({ button: 'right' })
  await menuItem(page, 'Rename…').click()
  const ask = page.getByRole('dialog', { name: `Rename ${name}` })
  await expect(ask.getByLabel('Calendar name')).toHaveValue(name)
  await answerText(page, renamed, 'Rename')
  await expect(row(page, renamed)).toHaveCount(1)
  expect((await calendarNamed(ALICE, renamed))?.id).toBeTruthy()
})

test('WM-CAL-089: Share… in the menu and the share button open the calendar share dialog', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Menu share')
  await seed.calendar(name)
  await open('#/calendar/week/2029-01-19')
  await ready(page)
  const dialog = page.getByRole('dialog', { name: `Share calendar “${name}”` })
  await row(page, name).click({ button: 'right' })
  await menuItem(page, 'Share…').click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(dialog).toBeHidden()
  await row(page, name).hover()
  await row(page, name)
    .getByRole('button', { name: `Share ${name}` })
    .click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Done' }).click()
})

test('WM-CAL-090: Delete… in the calendar menu asks the same question as the cross; the default calendar has none', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Menu delete')
  await seed.calendar(name)
  await open('#/calendar/week/2029-01-20')
  await ready(page)
  await row(page, name).click({ button: 'right' })
  await menuItem(page, 'Delete…').click()
  const sure = page.getByRole('dialog', { name: `Delete ${name}` })
  await expect(sure).toContainText(`Delete the calendar "${name}" and all its events?`)
  await sure.getByRole('button', { name: 'Cancel' }).click()
  await expect(row(page, name)).toHaveCount(1)
  await row(page, name).click({ button: 'right' })
  await menuItem(page, 'Delete…').click()
  await answerConfirm(page, 'Delete')
  await expect(row(page, name)).toHaveCount(0)
  expect(await calendarNamed(ALICE, name)).toBeUndefined()
  const defaultName = ((await calendarsOf(ALICE)).find((c) => c.isDefault) as { name: string }).name
  await row(page, defaultName).click({ button: 'right' })
  await expect(menuItem(page, 'Rename…')).toBeVisible()
  await expect(menuItem(page, 'Delete…')).toHaveCount(0)
})

test('WM-CAL-123: calendars are sorted by the collator of the language: fr-CA and English differ on accents', async ({
  page,
  open,
  seed,
}) => {
  const tag = unique('Zq')
  for (const word of ['coté', 'cote', 'côte']) await seed.calendar(`${tag} ${word}`)
  const mine = async () =>
    (
      await side(page)
        .locator('.cal-item')
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-calendar') ?? ''))
    ).filter((n) => n.startsWith(tag))
  await open()
  await page.goto('/webmail/?lang=fr-CA#/calendar/week/2029-02-01')
  await ready(page)
  await expect.poll(mine).toEqual([`${tag} cote`, `${tag} côte`, `${tag} coté`])
  await page.goto('/webmail/?lang=en#/calendar/week/2029-02-01')
  await page.reload()
  await ready(page)
  await expect.poll(mine).toEqual([`${tag} cote`, `${tag} coté`, `${tag} côte`])
})
