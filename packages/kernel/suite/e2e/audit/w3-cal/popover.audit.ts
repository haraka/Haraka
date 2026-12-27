import type { Locator, Page } from '@playwright/test'
import {
  accountOf,
  ALICE,
  BOB,
  box,
  expect,
  inviteAlice,
  jmap,
  person,
  popover,
  ready,
  scope,
  shareReadOnly,
  stored,
  test,
  unique,
} from './a-support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const go = (page: Page, hash: string) =>
  page.evaluate((h) => {
    location.hash = h
  }, hash)
const menu = (page: Page, name: string) => page.getByRole('menu', { name, exact: true })
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
/**
 * Opens a popover and checks that the focus is on Edit. Other tests of the run change alice's calendar, the page
 * reloads on each push, and a reload moves the focus off Edit (BUG w3-cal-22); so the opening is retried as a whole.
 */
async function opensFocused(page: Page, pop: Locator, open: () => Promise<void>): Promise<void> {
  await expect(async () => {
    if (await pop.count()) await page.keyboard.press('Escape')
    await expect(pop).toHaveCount(0)
    await open()
    await expect(pop.getByRole('button', { name: 'Edit' })).toBeFocused({ timeout: 2000 })
  }).toPass()
}
const confirm = (page: Page, title: string) => page.getByRole('dialog', { name: `Delete "${title}"?` })

test('WM-CAL-035: an agenda row shows dot, time range, title, location and "repeats" for occurrences', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Agenda row')
  const once = unique('Agenda once')
  await seed.event({
    title,
    start: '2028-01-10T09:00',
    duration: 'PT30M',
    location: 'Room 4',
    rule: { frequency: 'weekly', count: 3 },
  })
  await seed.event({ title: once, start: '2028-01-11T13:00', location: 'Annex' })
  await open('#/calendar/agenda/2028-01-10')
  await ready(page)
  const rows = page.locator('.agenda-event', { hasText: title })
  await expect(rows).toHaveCount(3)
  for (const row of await rows.all()) {
    await expect(row.locator('.dot')).toBeVisible()
    expect(await row.locator('.dot').evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
      'rgba(0, 0, 0, 0)',
    )
    await expect(row.locator('.agenda-time')).toHaveText(/^0?9:00 – 0?9:30$/)
    await expect(row.locator('.event-title')).toHaveText(title)
    await expect(row).toContainText('Room 4')
    await expect(row).toContainText('repeats')
  }
  const single = page.locator('.agenda-event', { hasText: once })
  await expect(single.locator('.agenda-time')).toHaveText(/^13:00 – 14:00$/)
  await expect(single).toContainText('Annex')
  await expect(single).not.toContainText('repeats')
})

test('WM-CAL-036: a click on an event box, all-day bar, month chip or agenda row opens its popover, focus on Edit', async ({
  page,
  open,
  seed,
}) => {
  const timed = unique('Pop timed')
  const bar = unique('Pop allday')
  await seed.event({ title: timed, start: '2028-01-12T10:00' })
  await seed.event({ title: bar, start: '2028-01-13', allDay: true })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  const surfaces: [string, string, string][] = [
    ['#/calendar/week/2028-01-12', `.event-box[data-event="${timed}"]`, timed],
    ['#/calendar/week/2028-01-12', `.event-bar:has-text("${bar}")`, bar],
    ['#/calendar/month/2028-01-12', `.month-event:has-text("${timed}")`, timed],
    ['#/calendar/month/2028-01-12', `.month-event:has-text("${bar}")`, bar],
    ['#/calendar/agenda/2028-01-12', `.agenda-event:has-text("${timed}")`, timed],
    ['#/calendar/agenda/2028-01-12', `.agenda-event:has-text("${bar}")`, bar],
  ]
  for (const [hash, selector, name] of surfaces) {
    await go(page, hash)
    await ready(page)
    const anchor = page.locator(selector).first()
    const pop = popover(page, name)
    await opensFocused(page, pop, () => anchor.click())
    await page.keyboard.press('Escape')
    await expect(pop).toHaveCount(0)
  }
})

test('WM-CAL-036: the popover keeps the focus on Edit while the calendar reloads behind it', async ({
  page,
  open,
  seed,
}) => {
  test.fail(
    true,
    'BUG w3-cal-22: any re-render of the calendar (push update, late load) moves the focus from Edit back to the event',
  )
  const title = unique('Pop focus')
  await seed.event({ title, start: '2028-01-12T10:00' })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  await box(page, title).click()
  await expect(popover(page, title).getByRole('button', { name: 'Edit' })).toBeFocused()
  const other = unique('Pop other')
  await seed.event({ title: other, start: '2028-01-12T14:00' })
  await expect(box(page, other)).toBeVisible()
  await expect(popover(page, title).getByRole('button', { name: 'Edit' })).toBeFocused()
})

test('WM-CAL-037: the popover header has the calendar colour dot, the calendar name and a Close (Esc) button', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Teal cal')
  const title = unique('Pop header')
  const calendarId = await seed.calendar(name, { color: '#00838f' })
  await seed.event({ title, start: '2028-01-12T10:00', calendarId })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  await box(page, title).click()
  const pop = popover(page, title)
  const head = pop.locator('.popover-head')
  await expect(head).toContainText(name)
  await expect(head.locator('.dot')).toHaveCSS('background-color', 'rgb(0, 131, 143)')
  const close = head.getByRole('button', { name: 'Close' })
  await expect(close).toHaveAttribute('title', 'Close (Esc)')
})

test('WM-CAL-038: the popover "when" line for a timed, a multi-day timed, an all-day and an all-day range event', async ({
  page,
  open,
  seed,
}) => {
  const timed = unique('When timed')
  const multi = unique('When multi')
  const day = unique('When day')
  const range = unique('When range')
  await seed.event({ title: timed, start: '2028-01-18T10:00', duration: 'PT1H30M' })
  await seed.event({ title: multi, start: '2028-01-19T15:00', duration: 'PT23H30M' })
  await seed.event({ title: day, start: '2028-01-19', allDay: true })
  await seed.event({ title: range, start: '2028-01-22', allDay: true, duration: 'P2D' })
  await open('#/calendar/week/2028-01-18')
  await ready(page)
  const when = async (locator: string, name: string, expected: string) => {
    await page.locator(locator).first().click()
    await expect(popover(page, name).locator('.popover-when')).toHaveText(expected)
    await page.keyboard.press('Escape')
  }
  await when(`.event-box[data-event="${timed}"]`, timed, 'Tuesday 18 January, 10:00 – 11:30 (1 hour 30 minutes)')
  await when(
    `.event-box[data-event="${multi}"]`,
    multi,
    'Wednesday 19 January, 15:00 – Thursday 20 January 14:30 (23 hours 30 minutes)',
  )
  await when(`.event-bar:has-text("${day}")`, day, 'Wednesday 19 January, all day')
  await when(`.event-bar:has-text("${range}")`, range, 'Saturday 22 January – Sunday 23 January')
})

test('WM-CAL-039: only the address in the popover location is a link, without the trailing full stop', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Pop link')
  await seed.event({ title, start: '2028-01-12T10:00', location: 'Room 4, map: https://example.org/map?floor=2.' })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  await box(page, title).click()
  const where = popover(page, title).locator('.popover-location')
  await expect(where).toHaveText('Room 4, map: https://example.org/map?floor=2.')
  const links = where.getByRole('link')
  await expect(links).toHaveCount(1)
  await expect(links).toHaveText('https://example.org/map?floor=2')
  await expect(links).toHaveAttribute('href', 'https://example.org/map?floor=2')
  await expect(links).toHaveAttribute('target', '_blank')
  const rel = (await links.getAttribute('rel'))?.split(' ') ?? []
  expect(rel).toEqual(expect.arrayContaining(['noopener', 'noreferrer', 'nofollow']))
})

test('WM-CAL-040: a long description is clipped to six lines with Show more, then to sixty with Show less', async ({
  page,
  open,
  seed,
}) => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `row ${i + 1}`).join('\n')
  const ten = unique('Pop ten')
  const huge = unique('Pop huge')
  const short = unique('Pop short')
  await seed.event({ title: ten, start: '2028-01-12T09:00', duration: 'PT30M', description: lines(10) })
  await seed.event({ title: huge, start: '2028-01-12T11:00', duration: 'PT30M', description: lines(70) })
  await seed.event({ title: short, start: '2028-01-12T13:00', duration: 'PT30M', description: lines(5) })
  await open('#/calendar/week/2028-01-12')
  await ready(page)

  await box(page, ten).click()
  let text = popover(page, ten).locator('.popover-description p')
  await expect(text).toContainText('row 6…')
  await expect(text).not.toContainText('row 7')
  let more = popover(page, ten).getByRole('button', { name: 'Show more' })
  await expect(more).toHaveAttribute('aria-expanded', 'false')
  await more.click()
  const less = popover(page, ten).getByRole('button', { name: 'Show less' })
  await expect(less).toHaveAttribute('aria-expanded', 'true')
  await expect(text).toContainText('row 10')
  await expect(text).not.toContainText('…')
  await less.click()
  await expect(text).not.toContainText('row 7')
  await page.keyboard.press('Escape')

  await box(page, huge).click()
  text = popover(page, huge).locator('.popover-description p')
  more = popover(page, huge).getByRole('button', { name: 'Show more' })
  await more.click()
  await expect(text).toContainText('row 60…')
  await expect(text).not.toContainText('row 61')
  await page.keyboard.press('Escape')

  await box(page, short).click()
  await expect(popover(page, short).locator('.popover-description')).toContainText('row 5')
  await expect(popover(page, short).getByRole('button', { name: /Show (more|less)/ })).toHaveCount(0)
})

test('WM-CAL-041: the popover of a repeating occurrence says "Repeats"; a single event does not', async ({
  page,
  open,
  seed,
}) => {
  const series = unique('Pop series')
  const once = unique('Pop once')
  await seed.event({ title: series, start: '2028-01-12T09:00', rule: { frequency: 'daily', count: 2 } })
  await seed.event({ title: once, start: '2028-01-12T13:00' })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  await box(page, series).first().click()
  await expect(popover(page, series).getByText('Repeats', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await box(page, once).click()
  await expect(popover(page, once)).toBeVisible()
  await expect(popover(page, once).getByText('Repeats', { exact: true })).toHaveCount(0)
})

test('WM-CAL-042: the popover lists the replies of the participants with their status', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Pop people')
  await seed.event({
    title,
    start: '2028-01-12T10:00',
    participants: {
      a: person('Fay Fox', 'fay@example.org', 'accepted'),
      b: person('Bea Bee', 'bea@example.org', 'tentative'),
      c: person('', 'cy@example.org', 'declined'),
      d: person('Di Dee', 'di@example.org', 'needs-action'),
      e: person('Ed Eel', 'ed@example.org', 'delegated'),
    },
  })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  await box(page, title).click()
  const replies = popover(page, title).getByRole('list', { name: 'Replies' })
  const entries = [
    ['Fay Fox', 'Accepted'],
    ['Bea Bee', 'Maybe'],
    ['cy@example.org', 'Declined'],
    ['Di Dee', 'Not answered yet'],
    ['Ed Eel', 'Delegated'],
  ] as const
  for (const [who, status] of entries)
    await expect(replies.getByRole('listitem').filter({ hasText: who })).toHaveText(`${who} · ${status}`)
})

test('WM-CAL-043: Edit closes the popover and opens the dialog with this occurrence and the series rule', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Pop edit')
  await seed.event({ title, start: '2028-01-24T10:00', rule: { frequency: 'weekly', count: 3 } })
  await open('#/calendar/week/2028-01-31')
  await ready(page)
  await box(page, title).click()
  await popover(page, title).getByRole('button', { name: 'Edit' }).click()
  await expect(popover(page, title)).toHaveCount(0)
  const dialog = page.getByRole('dialog', { name: 'Edit event' })
  await expect(dialog.getByLabel('Title')).toHaveValue(title)
  await expect(dialog.getByLabel('Starts')).toHaveValue('2028-01-31')
  await expect(dialog.getByLabel('Start time')).toHaveValue('10:00')
  await expect(dialog.getByLabel('End time')).toHaveValue('11:00')
  await expect(dialog.getByLabel('Repeat').locator('option:checked')).toHaveText('Weekly on Monday')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
})

test('WM-CAL-044: popover Delete asks to confirm a single event, and which events for a series', async ({
  page,
  open,
  seed,
  track,
}) => {
  const single = track(unique('Pop del one'))
  const series = track(unique('Pop del series'))
  await seed.event({ title: single, start: '2028-01-12T10:00' })
  await seed.event({ title: series, start: '2028-01-12T13:00', rule: { frequency: 'daily', count: 2 } })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  await box(page, single).click()
  await popover(page, single).getByRole('button', { name: 'Delete' }).click()
  const ask = confirm(page, single)
  await expect(ask.getByRole('button', { name: 'Delete', exact: true })).toHaveClass(/danger/)
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(box(page, single)).toHaveCount(1)
  expect(await stored(single)).toHaveLength(1)

  await box(page, series).first().click()
  await popover(page, series).getByRole('button', { name: 'Delete' }).click()
  const which = scope(page, 'Delete')
  await expect(which.getByRole('button', { name: 'This event' })).toBeFocused()
  await expect(which.getByRole('button')).toHaveText([
    'This event',
    'This and following events',
    'All events',
    'Cancel',
  ])
  await which.getByRole('button', { name: 'Cancel' }).click()
  await expect(box(page, series)).toHaveCount(2)
})

test('WM-CAL-045: Escape, a click outside and the Close button close the popover and give the focus back', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Pop close')
  await seed.event({ title, start: '2028-01-12T10:00' })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  const anchor = box(page, title)
  const pop = popover(page, title)
  const closers = {
    Escape: () => page.keyboard.press('Escape'),
    'a click outside': () => page.locator('.cal-title').click(),
    'the Close button': () => pop.getByRole('button', { name: 'Close' }).click(),
  }
  for (const [how, close] of Object.entries(closers)) {
    await anchor.click()
    await expect(pop, how).toBeVisible()
    await close()
    await expect(pop, how).toHaveCount(0)
    await expect(anchor, how).toBeFocused()
  }
})

test('WM-CAL-046: a popover at the right edge opens left of its event, inside the shell and the window', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Pop edge')
  await seed.event({ title, start: '2028-01-16T10:00' })
  await open('#/calendar/week/2028-01-16')
  await ready(page)
  await box(page, title).click()
  const pop = popover(page, title)
  await expect(pop).toBeVisible()
  const [a, p, shell] = await Promise.all([
    box(page, title).boundingBox(),
    pop.boundingBox(),
    page.locator('.app').boundingBox(),
  ])
  if (a === null || p === null || shell === null) throw new Error('no boxes')
  const view = page.viewportSize()
  expect(p.x + p.width).toBeLessThanOrEqual(a.x)
  expect(p.x).toBeGreaterThanOrEqual(shell.x)
  expect(p.x + p.width).toBeLessThanOrEqual(shell.x + shell.width)
  expect(p.y).toBeGreaterThanOrEqual(0)
  expect(p.y + p.height).toBeLessThanOrEqual(view?.height ?? 0)
})

test('WM-CAL-048: the event menu is titled with the event and offers Edit, Duplicate and Delete…', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Menu own')
  await seed.event({ title, start: '2028-01-12T10:00' })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  await box(page, title).click({ button: 'right' })
  const own = menu(page, title)
  await expect(own.getByRole('menuitem')).toHaveText([/^Edit/, 'Duplicate', 'Delete…'])
  await expect(item(page, 'Edit')).toContainText('Enter')
  await expect(own.getByRole('menuitemcheckbox')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(own).toHaveCount(0)

  await box(page, title).focus()
  await page.keyboard.press('Shift+F10')
  await expect(menu(page, title)).toBeVisible()
  await expect(item(page, 'Edit')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Edit event' }).getByLabel('Title')).toHaveValue(title)
})

test('WM-CAL-048: an invited user also finds Going: Yes, Maybe and No in the event menu', async ({
  page,
  open,
  track,
}) => {
  const title = track(unique('Menu invited'))
  await inviteAlice(title, '2028-01-13T14:00')
  await open('#/calendar/week/2028-01-13')
  await ready(page)
  await expect(box(page, title)).toHaveCount(1)
  await box(page, title).click({ button: 'right' })
  await expect(menu(page, title).getByRole('menuitem')).toHaveText([/^Edit/, 'Duplicate', 'Delete…'])
  await expect(menu(page, title).getByRole('menuitemcheckbox')).toHaveText(['Going: Yes', 'Going: Maybe', 'Going: No'])
  await page.getByRole('menuitemcheckbox', { name: 'Going: Maybe' }).click()
  await expect(page.getByRole('status')).toContainText('Reply sent: Maybe')
  await box(page, title).click({ button: 'right' })
  await expect(page.getByRole('menuitemcheckbox', { name: 'Going: Maybe' })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
})

test('WM-CAL-049: the menu item Edit opens the Edit event dialog', async ({ page, open, seed }) => {
  const title = unique('Menu edit')
  await seed.event({ title, start: '2028-01-12T10:00', location: 'Room 5' })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  await box(page, title).click({ button: 'right' })
  await item(page, 'Edit').click()
  const dialog = page.getByRole('dialog', { name: 'Edit event' })
  await expect(dialog.getByLabel('Title')).toHaveValue(title)
  await expect(dialog.getByLabel('Location')).toHaveValue('Room 5')
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeVisible()
})

test('WM-CAL-049: on a calendar shared read-only the menu item is Open, without Delete…, and the dialog has no Save', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Shared ro')
  const title = unique('Menu open')
  const calendarId = await seed.calendar(name)
  await seed.event({ title, start: '2028-01-12T10:00', calendarId })
  await shareReadOnly(calendarId, true)
  try {
    await open(`#/account/${await accountOf(ALICE)}/calendar/week/2028-01-12`, BOB)
    await ready(page)
    await box(page, title).click({ button: 'right' })
    await expect(menu(page, title).getByRole('menuitem')).toHaveText([/^Open/])
    await item(page, 'Open').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByLabel('Title')).toHaveValue(title)
    await expect(dialog.getByRole('button', { name: 'Save' })).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: 'Delete' })).toHaveCount(0)
  } finally {
    await shareReadOnly(calendarId, false)
  }
})

test('WM-CAL-049: the dialog of a read-only calendar is a view-only dialog', async ({ page, open, seed }) => {
  test.fail(true, 'BUG w3-cal-20: the read-only event dialog is titled "Edit event" and its fields stay editable')
  const name = unique('Shared ro2')
  const title = unique('Menu viewonly')
  const calendarId = await seed.calendar(name)
  await seed.event({ title, start: '2028-01-12T10:00', calendarId })
  await shareReadOnly(calendarId, true)
  try {
    await open(`#/account/${await accountOf(ALICE)}/calendar/week/2028-01-12`, BOB)
    await ready(page)
    await box(page, title).click({ button: 'right' })
    await item(page, 'Open').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('button', { name: 'Save' })).toHaveCount(0)
    await expect(dialog.getByLabel('Title')).not.toBeEditable()
  } finally {
    await shareReadOnly(calendarId, false)
  }
})

test('WM-CAL-050: Duplicate opens a New event prefilled with the event, but without its video call', async ({
  page,
  open,
  seed,
  track,
}) => {
  const series = track(unique('Menu copy'))
  const video = track(unique('Menu copy video'))
  const calendarId = await seed.defaultCalendar()
  const accountId = await accountOf(ALICE)
  const base = { '@type': 'Event', calendarIds: { [calendarId]: true }, timeZone: 'Europe/London' }
  const [made] = await jmap(ALICE, [
    [
      'CalendarEvent/set',
      {
        accountId,
        create: {
          s: {
            ...base,
            title: series,
            start: '2028-01-24T10:00:00',
            duration: 'PT1H30M',
            description: 'Agenda in the notes',
            locations: { l1: { '@type': 'Location', name: 'Room 9' } },
            recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 3 },
            participants: { g: person('Gus Gee', 'gus@example.org', 'needs-action') },
          },
          v: {
            ...base,
            title: video,
            start: '2028-01-25T13:00:00',
            duration: 'PT1H',
            description: 'Bring the slides',
            'harakamail.com:video': true,
          },
        },
      },
      's',
    ],
  ])
  expect(made?.created?.v?.virtualLocations?.video?.uri, 'the server made a video call').toBeTruthy()
  expect(made?.created?.v?.description, 'the call is also a line of the description').toContain('Video call: ')
  await open('#/calendar/week/2028-01-24')
  await ready(page)

  await test.step('prefilled with title, times, rule, location, participants', async () => {
    await box(page, series).click({ button: 'right' })
    await item(page, 'Duplicate').click()
    const dialog = page.getByRole('dialog', { name: 'New event' })
    await expect(dialog.getByLabel('Title')).toHaveValue(series)
    await expect(dialog.getByLabel('Starts')).toHaveValue('2028-01-24')
    await expect(dialog.getByLabel('Start time')).toHaveValue('10:00')
    await expect(dialog.getByLabel('End time')).toHaveValue('11:30')
    await expect(dialog.getByLabel('Location')).toHaveValue('Room 9')
    await expect(dialog.getByRole('textbox', { name: 'Participants' })).toHaveValue(/gus@example\.org/)
    await expect(dialog.getByLabel('Repeat').locator('option:checked')).toHaveText('Weekly on Monday')
    await expect(dialog.getByLabel('Description')).toHaveValue('Agenda in the notes')
    await dialog.getByLabel('Send invitations and updates to participants').uncheck()
    await dialog.getByLabel('Start time').fill('15:00')
    await dialog.getByLabel('End time').fill('16:30')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
    await expect(box(page, series)).toHaveCount(2)
    expect(await stored(series)).toHaveLength(2)
  })

  await test.step('the video call and its description line are dropped', async () => {
    await box(page, video).click({ button: 'right' })
    await item(page, 'Duplicate').click()
    const dialog = page.getByRole('dialog', { name: 'New event' })
    await expect(dialog.getByLabel('Title')).toHaveValue(video)
    await expect(dialog.getByLabel('Description')).toHaveValue('Bring the slides')
    await expect(dialog.getByLabel('Add video call')).not.toBeChecked()
    await dialog.getByLabel('Start time').fill('16:00')
    await dialog.getByLabel('End time').fill('17:00')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
    await expect(box(page, video)).toHaveCount(2)
    const copy = (await stored(video)).find((e) => String(e.start).includes('T16:00'))
    expect(copy?.virtualLocations ?? null).toBeNull()
    expect(copy?.description).toBe('Bring the slides')
  })
})

test('WM-CAL-051: the menu item Delete… confirms a single event and asks which events for a series', async ({
  page,
  open,
  seed,
  track,
}) => {
  const single = track(unique('Menu del one'))
  const series = track(unique('Menu del series'))
  await seed.event({ title: single, start: '2028-01-12T10:00' })
  await seed.event({ title: series, start: '2028-01-12T13:00', rule: { frequency: 'daily', count: 2 } })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  await box(page, single).click({ button: 'right' })
  await item(page, 'Delete…').click()
  await confirm(page, single).getByRole('button', { name: 'Cancel' }).click()
  await expect(box(page, single)).toHaveCount(1)
  await box(page, single).click({ button: 'right' })
  await item(page, 'Delete…').click()
  await confirm(page, single).getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(box(page, single)).toHaveCount(0)
  await expect.poll(() => stored(single)).toHaveLength(0)

  await box(page, series).first().click({ button: 'right' })
  await item(page, 'Delete…').click()
  const which = scope(page, 'Delete')
  await expect(which).toBeVisible()
  await which.getByRole('button', { name: 'Cancel' }).click()
  await expect(box(page, series)).toHaveCount(2)
})

test('WM-CAL-052: Enter and Space on a focused event open the popover', async ({ page, open, seed }) => {
  const title = unique('Key open')
  await seed.event({ title, start: '2028-01-12T10:00' })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  const anchor = box(page, title)
  for (const key of ['Enter', 'Space']) {
    await opensFocused(page, popover(page, title), async () => {
      await anchor.focus()
      await page.keyboard.press(key)
    })
    await page.keyboard.press('Escape')
    await expect(popover(page, title), key).toHaveCount(0)
    await expect(anchor, key).toBeFocused()
  }
  await page.keyboard.press('Tab')
  await expect(anchor).not.toBeFocused()
})

test('WM-CAL-066: a single event is deleted from its popover, its menu or its dialog; Cancel keeps it', async ({
  page,
  open,
  seed,
  track,
}) => {
  const titles = [track(unique('Del popover')), track(unique('Del menu')), track(unique('Del dialog'))] as const
  for (const [i, title] of titles.entries())
    await seed.event({ title, start: `2028-01-12T${String(9 + i * 2).padStart(2, '0')}:00` })
  await open('#/calendar/week/2028-01-12')
  await ready(page)
  const [viaPopover, viaMenu, viaDialog] = titles

  await box(page, viaPopover).click()
  await popover(page, viaPopover).getByRole('button', { name: 'Delete' }).click()
  await confirm(page, viaPopover).getByRole('button', { name: 'Cancel' }).click()
  await expect(box(page, viaPopover)).toHaveCount(1)
  await box(page, viaPopover).click()
  await popover(page, viaPopover).getByRole('button', { name: 'Delete' }).click()
  await confirm(page, viaPopover).getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(box(page, viaPopover)).toHaveCount(0)

  await box(page, viaMenu).click({ button: 'right' })
  await item(page, 'Delete…').click()
  await confirm(page, viaMenu).getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(box(page, viaMenu)).toHaveCount(0)

  await box(page, viaDialog).click()
  await popover(page, viaDialog).getByRole('button', { name: 'Edit' }).click()
  await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Delete' }).click()
  await confirm(page, viaDialog).getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(box(page, viaDialog)).toHaveCount(0)

  for (const title of titles) await expect.poll(() => stored(title), title).toHaveLength(0)
})

test('WM-CAL-067: deleting an occurrence asks this / following / all and applies the answer', async ({
  page,
  open,
  seed,
  track,
}) => {
  const title = track(unique('Del series'))
  const first = track(unique('Del first'))
  const everything = track(unique('Del all'))
  const id = await seed.event({ title, start: '2028-02-07T10:00', rule: { frequency: 'weekly', count: 4 } })
  await seed.event({ title: first, start: '2028-02-08T10:00', rule: { frequency: 'weekly', count: 3 } })
  await seed.event({ title: everything, start: '2028-02-09T10:00', rule: { frequency: 'weekly', count: 3 } })
  await open('#/calendar/month/2028-02-07')
  await ready(page)
  const chips = (name: string) => page.locator('.month-event', { hasText: name })
  const deleteNth = async (name: string, n: number, answer: string) => {
    await chips(name).nth(n).click()
    await popover(page, name).getByRole('button', { name: 'Delete' }).click()
    await scope(page, 'Delete').getByRole('button', { name: answer, exact: true }).click()
  }
  await expect(chips(title)).toHaveCount(4)

  await deleteNth(title, 1, 'This event')
  await expect(chips(title)).toHaveCount(3)
  await expect(page.locator('.month-cell[data-day="2028-02-14"] .month-event', { hasText: title })).toHaveCount(0)

  await deleteNth(title, 1, 'This and following events')
  await expect(chips(title)).toHaveCount(1)
  const [kept] = await stored(title)
  expect(kept?.id).toBe(id)
  expect(JSON.stringify(kept?.recurrenceRule)).not.toContain('"count":4')

  await deleteNth(first, 0, 'This and following events')
  await expect(chips(first)).toHaveCount(0)
  await expect.poll(() => stored(first)).toHaveLength(0)

  await deleteNth(everything, 1, 'All events')
  await expect(chips(everything)).toHaveCount(0)
  await expect.poll(() => stored(everything)).toHaveLength(0)
})
