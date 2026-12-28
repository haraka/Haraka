import type { Locator, Page } from '@playwright/test'
import {
  ALICE,
  box,
  createEvent,
  eventOf,
  ensureCalendar,
  eventsTitled,
  expect,
  type Json,
  login,
  newEvent,
  openEdit,
  test,
} from './support.ts'

const weekly = (title: string, start: string, rule: Json = { count: 5 }): Json => ({
  title,
  start,
  timeZone: 'Europe/London',
  recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', ...rule },
})

const scope = (page: Page): Locator => page.getByRole('dialog', { name: 'Change a repeating event' })
const requests = (page: Page): string[] => {
  const sent: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/jmap/api') && (r.postData() ?? '').includes('CalendarEvent/set'))
      sent.push(r.postData() ?? '')
  })
  return sent
}

/** The Edit dialog of the occurrence of `title` in the week of `date`. */
async function editAt(page: Page, title: string, date: string): Promise<Locator> {
  await page.goto(`/webmail/#/calendar/week/${date}`)
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  return openEdit(page, box(page, title))
}

test('WM-EVT-002: Edit event shows the stored values; an occurrence shows its own times and the series rule', async ({
  page,
}) => {
  await createEvent(ALICE, {
    title: 'EVT-002 single',
    start: '2030-02-05T14:30:00',
    timeZone: 'Europe/London',
    duration: 'PT45M',
    description: 'Stored notes',
    locations: { l1: { '@type': 'Location', name: 'Stored room' } },
    alerts: { a1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT30M' } } },
  })
  await createEvent(ALICE, {
    ...weekly('EVT-002 series', '2030-02-04T10:00:00', { count: 4 }),
    recurrenceOverrides: { '2030-02-11T10:00:00': { start: '2030-02-11T13:15:00', duration: 'PT30M' } },
  })
  await login(page, '#/calendar/week/2030-02-04')
  const single = await openEdit(page, box(page, 'EVT-002 single'))
  await expect(single).toBeVisible()
  const values = {
    Title: 'EVT-002 single',
    Starts: '2030-02-05',
    'Start time': '14:30',
    'End time': '15:15',
    'Time zone': 'Europe/London',
    Location: 'Stored room',
    Description: 'Stored notes',
  }
  for (const [label, value] of Object.entries(values))
    await expect(single.getByLabel(label, { exact: true })).toHaveValue(value)
  await expect(single.getByLabel('Alert 1')).toHaveValue('30')
  await single.getByRole('button', { name: 'Cancel' }).click()
  const second = await editAt(page, 'EVT-002 series', '2030-02-11')
  await expect(second.getByLabel('Starts')).toHaveValue('2030-02-11')
  await expect(second.getByLabel('Start time')).toHaveValue('13:15')
  await expect(second.getByLabel('End time')).toHaveValue('13:45')
  await expect(second.getByLabel('Repeat')).toHaveValue('weekly')
  await expect(second.locator('.rule-text')).toHaveText('Weekly, 4 times')
})

test('WM-EVT-051: saving a series occurrence unchanged closes the dialog with no question and no request', async ({
  page,
}) => {
  await createEvent(ALICE, weekly('EVT-051 same', '2030-03-04T09:00:00'))
  await login(page, '#/calendar/week/2030-03-11')
  const sent = requests(page)
  const edit = await openEdit(page, box(page, 'EVT-051 same'))
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(edit).toBeHidden()
  await expect(scope(page)).toHaveCount(0)
  expect(sent).toEqual([])
})

test('WM-EVT-052: a change to an occurrence asks which events: this, this and following, all, cancel', async ({
  page,
}) => {
  await createEvent(ALICE, weekly('EVT-052 ask', '2030-03-04T09:00:00'))
  await login(page, '#/calendar/week/2030-03-11')
  const edit = await openEdit(page, box(page, 'EVT-052 ask'))
  await edit.getByLabel('Title').fill('EVT-052 asked')
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(scope(page)).toBeVisible()
  await expect(scope(page).getByRole('button')).toHaveText([
    'This event',
    'This and following events',
    'All events',
    'Cancel',
  ])
  await expect(scope(page).getByRole('button', { name: 'This event' })).toBeFocused()
})

test('WM-EVT-053: moving an occurrence to another calendar or changing its repeat offers only following and all', async ({
  page,
}) => {
  const work = await ensureCalendar(ALICE, 'Work')
  await createEvent(ALICE, weekly('EVT-053 scopes', '2030-03-04T09:00:00'))
  await login(page, '#/calendar/week/2030-03-11')
  const edit = await openEdit(page, box(page, 'EVT-053 scopes'))
  await edit.getByLabel('Calendar').selectOption(work)
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(scope(page).getByRole('button')).toHaveText(['This and following events', 'All events', 'Cancel'])
  await scope(page).getByRole('button', { name: 'Cancel' }).click()
  await edit.getByLabel('Calendar').selectOption({ index: 0 })
  await edit.getByLabel('Repeat').selectOption('daily')
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(scope(page).getByRole('button')).toHaveText(['This and following events', 'All events', 'Cancel'])
  await scope(page).getByRole('button', { name: 'Cancel' }).click()
  await edit.getByLabel('Repeat').selectOption('weekly')
  await edit.getByLabel('Location').fill('Somewhere')
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(scope(page).getByRole('button', { name: 'This event' })).toBeVisible()
})

test('WM-EVT-054: Cancel in the scope question returns to the form with the edits intact', async ({ page }) => {
  await createEvent(ALICE, weekly('EVT-054 back', '2030-03-04T09:00:00'))
  await login(page, '#/calendar/week/2030-03-11')
  const edit = await openEdit(page, box(page, 'EVT-054 back'))
  await edit.getByLabel('Title').fill('EVT-054 edited')
  await edit.getByLabel('Location').fill('Kept room')
  await edit.getByRole('button', { name: 'Save' }).click()
  await scope(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(scope(page)).toHaveCount(0)
  const form = page.getByRole('dialog', { name: 'Edit event' })
  await expect(form.getByLabel('Title')).toHaveValue('EVT-054 edited')
  await expect(form.getByLabel('Location')).toHaveValue('Kept room')
  expect(await eventsTitled(ALICE, 'EVT-054 edited')).toEqual([])
})

test('WM-EVT-055: scope "This event" changes that occurrence only', async ({ page }) => {
  // no other test has events on these Mondays: a month cell shows four events and hides the rest
  const id = await createEvent(ALICE, weekly('EVT-055 one', '2030-09-30T09:00:00'))
  const edit = await (async () => {
    await login(page, '#/calendar/week/2030-10-07')
    return openEdit(page, box(page, 'EVT-055 one'))
  })()
  await edit.getByLabel('Title').fill('EVT-055 only this')
  await edit.getByRole('button', { name: 'Save' }).click()
  await scope(page).getByRole('button', { name: 'This event' }).click()
  await expect(scope(page)).toHaveCount(0)
  await expect(box(page, 'EVT-055 only this')).toHaveCount(1)
  const stored = await eventOf(ALICE, id)
  expect(stored.title).toBe('EVT-055 one')
  expect(stored.recurrenceOverrides?.['2030-10-07T09:00:00']?.title).toBe('EVT-055 only this')
  expect(Object.keys(stored.recurrenceOverrides ?? {})).toEqual(['2030-10-07T09:00:00'])
  await page.goto('/webmail/#/calendar/month/2030-10-15')
  await expect(page.locator('.month-event', { hasText: 'EVT-055 one' })).toHaveCount(4)
  await expect(page.locator('.month-event', { hasText: 'EVT-055 only this' })).toHaveCount(1)
})

test('WM-EVT-056: scope "This and following" splits the series; a count is reduced by the occurrences before', async ({
  page,
}) => {
  await createEvent(ALICE, weekly('EVT-056 split', '2030-05-06T09:00:00', { count: 5 }))
  await login(page, '#/calendar/week/2030-05-20')
  const edit = await openEdit(page, box(page, 'EVT-056 split'))
  await edit.getByLabel('Title').fill('EVT-056 later')
  await edit.getByRole('button', { name: 'Save' }).click()
  await scope(page).getByRole('button', { name: 'This and following events' }).click()
  await expect(scope(page)).toHaveCount(0)
  await expect.poll(async () => (await eventsTitled(ALICE, 'EVT-056 later')).length).toBe(1)
  const [older] = await eventsTitled(ALICE, 'EVT-056 split')
  const [newer] = await eventsTitled(ALICE, 'EVT-056 later')
  const rule = (e: Json | undefined): Json => e?.recurrenceRule ?? {}
  expect(rule(older).count).toBeUndefined()
  expect(rule(older).until).toBe('2030-05-20T08:59:59')
  expect(newer?.start).toBe('2030-05-20T09:00:00')
  expect(rule(newer).count).toBe(3)
  expect(JSON.stringify(newer?.relatedTo ?? {})).toContain(String(older?.uid))
  await page.goto('/webmail/#/calendar/month/2030-05-15')
  await expect(page.locator('.month-event', { hasText: 'EVT-056 split' })).toHaveCount(2)
  await expect(page.locator('.month-event', { hasText: 'EVT-056 later' })).toHaveCount(2)
  await page.goto('/webmail/#/calendar/month/2030-06-15')
  // 27 May and 3 June close the three that remain of the five
  await expect(page.locator('.month-event', { hasText: 'EVT-056 later' })).toHaveCount(2)
  await expect(page.locator('.month-event', { hasText: 'EVT-056 split' })).toHaveCount(0)
})

test('WM-EVT-057: scope "All events" changes the whole series', async ({ page }) => {
  const id = await createEvent(ALICE, weekly('EVT-057 all', '2030-06-03T09:00:00', { count: 4 }))
  await login(page, '#/calendar/week/2030-06-10')
  const edit = await openEdit(page, box(page, 'EVT-057 all'))
  await edit.getByLabel('Title').fill('EVT-057 renamed')
  await edit.getByLabel('End time').fill('11:30')
  await edit.getByRole('button', { name: 'Save' }).click()
  await scope(page).getByRole('button', { name: 'All events' }).click()
  await expect(scope(page)).toHaveCount(0)
  await expect.poll(async () => (await eventOf(ALICE, id)).title).toBe('EVT-057 renamed')
  expect((await eventOf(ALICE, id)).duration).toBe('PT2H30M')
  await page.goto('/webmail/#/calendar/month/2030-06-15')
  await expect(page.locator('.month-event', { hasText: 'EVT-057 renamed' })).toHaveCount(4)
  await expect(page.locator('.month-event', { hasText: 'EVT-057 all' })).toHaveCount(0)
})

test('WM-EVT-058: Delete in the dialog: confirm for one event, scope question for a series, absent for a new event', async ({
  page,
}) => {
  await createEvent(ALICE, { title: 'EVT-058 single', start: '2030-07-02T09:00:00', timeZone: 'Europe/London' })
  await createEvent(ALICE, weekly('EVT-058 series', '2030-07-01T11:00:00', { count: 3 }))
  await login(page, '#/calendar/week/2030-07-01')
  const fresh = await newEvent(page)
  await expect(fresh.getByRole('button', { name: 'Delete' })).toHaveCount(0)
  await fresh.getByRole('button', { name: 'Cancel' }).click()
  const edit = await openEdit(page, box(page, 'EVT-058 single'))
  await expect(edit.getByRole('button', { name: 'Delete' })).toHaveClass(/push-right/)
  await edit.getByRole('button', { name: 'Delete' }).click()
  const sure = page.getByRole('dialog', { name: 'Delete "EVT-058 single"?' })
  await expect(sure).toBeVisible()
  await sure.getByRole('button', { name: 'Cancel' }).click()
  await expect(box(page, 'EVT-058 single')).toHaveCount(1)
  await edit.getByRole('button', { name: 'Delete' }).click()
  await sure.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(box(page, 'EVT-058 single')).toHaveCount(0)
  expect(await eventsTitled(ALICE, 'EVT-058 single')).toEqual([])
  const series = await openEdit(page, box(page, 'EVT-058 series'))
  await series.getByRole('button', { name: 'Delete' }).click()
  const ask = page.getByRole('dialog', { name: 'Delete a repeating event' })
  await expect(ask.getByRole('button')).toHaveText(['This event', 'This and following events', 'All events', 'Cancel'])
  await ask.getByRole('button', { name: 'All events' }).click()
  await expect(box(page, 'EVT-058 series')).toHaveCount(0)
  expect(await eventsTitled(ALICE, 'EVT-058 series')).toEqual([])
})
