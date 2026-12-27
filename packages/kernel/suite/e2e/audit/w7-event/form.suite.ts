import {
  allEvents,
  ALICE,
  box,
  calendarsOf,
  day,
  defaultCalendarId,
  eventsTitled,
  ensureCalendar,
  expect,
  fill,
  login,
  makeEvent,
  newEvent,
  openEdit,
  test,
} from './support.ts'

// Each test owns its dates: the suite server is shared by the files that run beside this one.

test('WM-EVT-001: New event from the sidebar, the c key and Options: focus, default calendar, start and end', async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date('2028-05-10T10:20:00+01:00'))
  await login(page, '#/calendar/week/2028-06-14')
  const defaultName = (await calendarsOf(ALICE)).find((c) => c.isDefault)?.name as string
  const dialog = await newEvent(page)
  await expect(dialog.getByLabel('Title')).toBeFocused()
  await expect(dialog.getByLabel('Calendar').locator('option:checked')).toHaveText(defaultName)
  // the sidebar button: the next full hour from now, an hour long
  await expect(dialog.getByLabel('Starts')).toHaveValue('2028-05-10')
  await expect(dialog.getByLabel('Start time')).toHaveValue('11:00')
  await expect(dialog.getByLabel('Ends', { exact: true })).toHaveValue('2028-05-10')
  await expect(dialog.getByLabel('End time')).toHaveValue('12:00')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  // the c key: 09:00 of the day on show
  await page.keyboard.press('c')
  const byKey = page.getByRole('dialog', { name: 'New event' })
  await expect(byKey.getByLabel('Title')).toBeFocused()
  await expect(byKey.getByLabel('Starts')).toHaveValue('2028-06-14')
  await expect(byKey.getByLabel('Start time')).toHaveValue('09:00')
  await expect(byKey.getByLabel('End time')).toHaveValue('10:00')
  await byKey.getByRole('button', { name: 'Cancel' }).click()
  // Options > New event
  await page.getByRole('button', { name: 'Options' }).click()
  await page.getByRole('menuitem', { name: 'New event' }).click()
  const byMenu = page.getByRole('dialog', { name: 'New event' })
  await expect(byMenu.getByLabel('Title')).toBeFocused()
  await expect(byMenu.getByLabel('Starts')).toHaveValue('2028-06-14')
  await expect(byMenu.getByLabel('Start time')).toHaveValue('09:00')
  await expect(byMenu.getByLabel('Ends', { exact: true })).toHaveValue('2028-06-14')
  await expect(byMenu.getByLabel('End time')).toHaveValue('10:00')
})

test('WM-EVT-003: an empty Title shows the placeholder, saves empty and reads "(No title)" everywhere', async ({
  page,
}) => {
  await login(page, '#/calendar/week/2028-07-03')
  const dialog = await newEvent(page)
  await expect(dialog.getByLabel('Title')).toHaveAttribute('placeholder', '(No title)')
  await fill(dialog, { start: ['2028-07-05', '09:00'], end: ['2028-07-05', '10:00'], location: 'Untitled room' })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const ev = day(page, '2028-07-05').locator('.event-box')
  await expect(ev).toHaveAttribute('aria-label', /^\(No title\), .* 9:00 to 10:00/)
  await expect(ev.locator('.event-title')).toHaveText('(No title)')
  await ev.click()
  await expect(
    page.getByRole('dialog', { name: '(No title)' }).getByRole('heading', { name: '(No title)' }),
  ).toBeVisible()
  const stored = (await allEvents(ALICE)).filter((e) => e.start?.startsWith('2028-07-05'))
  expect(stored).toHaveLength(1)
  expect(stored[0]?.title ?? '').toBe('')
})

test('WM-EVT-004: the Calendar select lists the calendars; the default is preselected; changing it moves the event', async ({
  page,
}) => {
  const work = await ensureCalendar(ALICE, 'Work')
  const home = await defaultCalendarId(ALICE)
  await login(page, '#/calendar/week/2028-07-10')
  const dialog = await newEvent(page)
  const select = dialog.getByLabel('Calendar')
  await expect(select.locator('option')).toContainText(['Work'])
  expect(await select.locator('option').evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).value))).toEqual(
    expect.arrayContaining([work, home]),
  )
  await expect(select).toHaveValue(home)
  await fill(dialog, { title: 'EVT-004 mover', start: ['2028-07-12', '09:00'], end: ['2028-07-12', '10:00'] })
  await dialog.getByLabel('Calendar').selectOption(work)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const [made] = await eventsTitled(ALICE, 'EVT-004 mover')
  expect(Object.keys(made?.calendarIds ?? {})).toEqual([work])
  const edit = await openEdit(page, box(page, 'EVT-004 mover'))
  await expect(edit.getByLabel('Calendar')).toHaveValue(work)
  await edit.getByLabel('Calendar').selectOption(home)
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(edit).toBeHidden()
  await expect
    .poll(async () => Object.keys((await eventsTitled(ALICE, 'EVT-004 mover'))[0]?.calendarIds ?? {}))
    .toEqual([home])
})

test('WM-EVT-005: All day hides the time fields, Time zone and the video call box; unticking brings them back', async ({
  page,
}) => {
  await login(page, '#/calendar/week/2028-07-17')
  const dialog = await newEvent(page)
  await dialog.getByLabel('Participants').fill('Bob Builder <bob@suite.test>')
  const hidden = [dialog.getByLabel('Start time'), dialog.getByLabel('End time'), dialog.getByLabel('Time zone')]
  const video = dialog.getByRole('checkbox', { name: 'Add video call' })
  for (const field of hidden) await expect(field).toBeVisible()
  await expect(video).toBeVisible()
  await dialog.getByLabel('All day').check()
  for (const field of hidden) await expect(field).toHaveCount(0)
  await expect(video).toHaveCount(0)
  await dialog.getByLabel('All day').uncheck()
  for (const field of hidden) await expect(field).toBeVisible()
  await expect(video).toBeVisible()
})

test('WM-EVT-006: Starts and Start time keep their values and are required', async ({ page }) => {
  await login(page, '#/calendar/week/2028-07-24')
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-006 values', start: ['2028-07-26', '08:15'], end: ['2028-07-26', '09:45'] })
  for (const [label, value] of [
    ['Starts', '2028-07-26'],
    ['Start time', '08:15'],
    ['End time', '09:45'],
  ] as const)
    await expect(dialog.getByLabel(label, { exact: true })).toHaveValue(value)
  for (const label of ['Starts', 'Start time'] as const) {
    const field = dialog.getByLabel(label, { exact: true })
    await expect(field).toHaveAttribute('required', '')
    const value = await field.inputValue()
    await field.fill('')
    expect(await field.evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true)
    await field.fill(value)
  }
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(box(page, 'EVT-006 values')).toHaveAttribute('aria-label', / 8:15 to 9:45/)
})

test('WM-EVT-007: All day event: the end date is the last day, inclusive', async ({ page }) => {
  await login(page, '#/calendar/week/2028-08-07')
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-007 three days' })
  await dialog.getByLabel('All day').check()
  await fill(dialog, { start: ['2028-08-08', ''], end: ['2028-08-10', ''] })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const [stored] = await eventsTitled(ALICE, 'EVT-007 three days')
  expect([stored?.showWithoutTime, stored?.duration, stored?.start]).toEqual([true, 'P3D', '2028-08-08T00:00:00'])
  await expect(page.locator('.event-bar[aria-label^="EVT-007 three days"]')).toBeVisible()
  const edit = await openEdit(page, page.locator('.event-bar[aria-label^="EVT-007 three days"]'))
  await expect(edit.getByLabel('Starts')).toHaveValue('2028-08-08')
  await expect(edit.getByLabel('Ends', { exact: true })).toHaveValue('2028-08-10')
  await month(page, '2028-08-09')
  for (const d of ['2028-08-07', '2028-08-11'])
    await expect(page.locator(`.month-cell[data-day="${d}"] .month-event`)).toHaveCount(0)
})

/** The month view around `date` (after the dialog of the test is closed). */
async function month(page: import('@playwright/test').Page, date: string): Promise<void> {
  await page.keyboard.press('Escape')
  await page.goto(`/webmail/#/calendar/month/${date}`)
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await expect(page.locator('.cal-month')).toBeVisible()
}

test('WM-EVT-008: an end before the start is refused with an alert and the dialog stays', async ({ page }) => {
  await login(page, '#/calendar/week/2028-08-14')
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-008 backwards', start: ['2028-08-15', '10:00'], end: ['2028-08-15', '09:00'] })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('The event must end after it starts')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled()
  expect(await eventsTitled(ALICE, 'EVT-008 backwards')).toEqual([])
  // the same time twice is not before
  await fill(dialog, { end: ['2028-08-15', '10:00'] })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(box(page, 'EVT-008 backwards')).toBeVisible()
})

test('WM-EVT-009: all day: an end date before the start is refused; end = start is one day', async ({ page }) => {
  await login(page, '#/calendar/week/2028-08-21')
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-009 one day' })
  await dialog.getByLabel('All day').check()
  await fill(dialog, { start: ['2028-08-23', ''], end: ['2028-08-22', ''] })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('The event must end after it starts')
  await expect(dialog).toBeVisible()
  expect(await eventsTitled(ALICE, 'EVT-009 one day')).toEqual([])
  await fill(dialog, { end: ['2028-08-23', ''] })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const [stored] = await eventsTitled(ALICE, 'EVT-009 one day')
  expect([stored?.showWithoutTime, stored?.duration]).toEqual([true, 'P1D'])
})

test('WM-EVT-010: a cleared date stops the submit in the browser; the dialog stays and nothing is sent', async ({
  page,
}) => {
  await login(page, '#/calendar/week/2028-08-28')
  const sent: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/jmap/api') && (r.postData() ?? '').includes('CalendarEvent/set'))
      sent.push(r.url())
  })
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-010 no start', start: ['2028-08-29', '09:00'], end: ['2028-08-29', '10:00'] })
  await dialog.getByLabel('Starts').fill('')
  await dialog.getByRole('button', { name: 'Save' }).click()
  expect(await dialog.getByLabel('Starts').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true)
  expect(await dialog.getByLabel('Starts').evaluate((el) => (el as HTMLInputElement).validationMessage)).not.toBe('')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await dialog.getByLabel('Ends', { exact: true }).fill('')
  await dialog.getByRole('button', { name: 'Save' }).click()
  expect(
    await dialog.getByLabel('Ends', { exact: true }).evaluate((el) => (el as HTMLInputElement).validity.valueMissing),
  ).toBe(true)
  await expect(dialog).toBeVisible()
  expect(sent).toEqual([])
  expect(await eventsTitled(ALICE, 'EVT-010 no start')).toEqual([])
})

test('WM-EVT-011: a time zone is stored with the event; the grid shows it in the browser zone', async ({ page }) => {
  await login(page, '#/calendar/week/2028-04-10')
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-011 New York', start: ['2028-04-11', '09:00'], end: ['2028-04-11', '10:00'] })
  await dialog.getByLabel('Time zone').fill('America/New_York')
  await dialog.getByLabel('Time zone').press('Tab')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const [stored] = await eventsTitled(ALICE, 'EVT-011 New York')
  expect([stored?.timeZone, stored?.start]).toEqual(['America/New_York', '2028-04-11T09:00:00'])
  // 09:00 EDT is 13:00 UTC, 14:00 in London (BST)
  await expect(box(page, 'EVT-011 New York')).toHaveAttribute('aria-label', / 14:00 to 15:00/)
  const edit = await openEdit(page, box(page, 'EVT-011 New York'))
  await expect(edit.getByLabel('Time zone')).toHaveValue('America/New_York')
  await expect(edit.getByLabel('Start time')).toHaveValue('09:00')
})

test('WM-EVT-012: an empty time zone is floating: the same clock time in any browser zone', async ({
  page,
  browser,
}) => {
  await login(page, '#/calendar/week/2028-04-17')
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-012 floating', start: ['2028-04-18', '09:00'], end: ['2028-04-18', '10:00'] })
  await expect(dialog.getByLabel('Time zone')).toHaveAttribute(
    'placeholder',
    'Floating (the same clock time everywhere)',
  )
  await dialog.getByLabel('Time zone').fill('')
  await dialog.getByLabel('Time zone').press('Tab')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const [stored] = await eventsTitled(ALICE, 'EVT-012 floating')
  expect(stored?.timeZone ?? null).toBeNull()
  await expect(box(page, 'EVT-012 floating')).toHaveAttribute('aria-label', / 9:00 to 10:00/)
  const other = await browser.newContext({ timezoneId: 'America/Los_Angeles', locale: 'en-GB' })
  try {
    const second = await other.newPage()
    await login(second, '#/calendar/week/2028-04-17')
    await expect(box(second, 'EVT-012 floating')).toHaveAttribute('aria-label', / 9:00 to 10:00/)
  } finally {
    await other.close()
  }
})

test('WM-EVT-013: a time zone the server refuses shows its error in the dialog; Save is usable again', async ({
  page,
}) => {
  await login(page, '#/calendar/week/2028-04-24')
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-013 nowhere', start: ['2028-04-25', '09:00'], end: ['2028-04-25', '10:00'] })
  await dialog.getByLabel('Time zone').fill('Nowhere/Land')
  await dialog.getByLabel('Time zone').press('Tab')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toContainText('timeZone')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled()
  expect(await eventsTitled(ALICE, 'EVT-013 nowhere')).toEqual([])
  await dialog.getByLabel('Time zone').fill('Europe/Paris')
  await dialog.getByLabel('Time zone').press('Tab')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  expect((await eventsTitled(ALICE, 'EVT-013 nowhere'))[0]?.timeZone).toBe('Europe/Paris')
})

test('WM-EVT-047: Save is disabled while the request runs, then the dialog closes and the event appears', async ({
  page,
}) => {
  await login(page, '#/calendar/week/2028-09-04')
  await page.route('**/jmap/api', async (route) => {
    if ((route.request().postData() ?? '').includes('CalendarEvent/set')) await new Promise((r) => setTimeout(r, 1500))
    await route.continue()
  })
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-047 busy', start: ['2028-09-05', '09:00'], end: ['2028-09-05', '10:00'] })
  const save = dialog.getByRole('button', { name: 'Save' })
  await save.click()
  await expect(save).toBeDisabled()
  await expect(dialog).toBeHidden()
  await expect(box(page, 'EVT-047 busy')).toBeVisible()
  expect(await eventsTitled(ALICE, 'EVT-047 busy')).toHaveLength(1)
})

test('WM-EVT-048: Enter in Title saves like the Save button', async ({ page }) => {
  await login(page, '#/calendar/week/2028-09-11')
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-048 enter', start: ['2028-09-12', '09:00'], end: ['2028-09-12', '10:00'] })
  await dialog.getByLabel('Title').press('Enter')
  await expect(dialog).toBeHidden()
  await expect(box(page, 'EVT-048 enter')).toBeVisible()
})

test('WM-EVT-049: Cancel and Escape close the dialog without saving or asking', async ({ page }) => {
  await login(page, '#/calendar/week/2028-09-18')
  for (const how of ['Cancel', 'Escape'] as const) {
    const dialog = await newEvent(page)
    await fill(dialog, { title: `EVT-049 ${how}`, start: ['2028-09-19', '09:00'], end: ['2028-09-19', '10:00'] })
    if (how === 'Cancel') await dialog.getByRole('button', { name: 'Cancel' }).click()
    else await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
  await expect(page.locator('.event-box')).toHaveCount(0)
  expect([...(await eventsTitled(ALICE, 'EVT-049 Cancel')), ...(await eventsTitled(ALICE, 'EVT-049 Escape'))]).toEqual(
    [],
  )
})

test('WM-EVT-050: a failed save shows the error, keeps the dialog open and Save usable', async ({ page }) => {
  await login(page, '#/calendar/week/2028-09-25')
  let fail = true
  await page.route('**/jmap/api', async (route) => {
    const calls = (route.request().postDataJSON() as { methodCalls: [string, unknown, string][] }).methodCalls
    const set = calls.find(([name]) => name === 'CalendarEvent/set')
    if (fail && set)
      return route.fulfill({
        json: {
          methodResponses: [['error', { type: 'serverFail', description: 'The disk is full' }, set[2]]],
          sessionState: 's',
        },
      })
    return route.continue()
  })
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-050 fails', start: ['2028-09-26', '09:00'], end: ['2028-09-26', '10:00'] })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toContainText(/disk is full|serverFail/)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled()
  fail = false
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(box(page, 'EVT-050 fails')).toBeVisible()
})

test('WM-EVT-035: a location shows in the box, the popover (linked), the agenda and the search', async ({ page }) => {
  await login(page, '#/calendar/week/2028-10-02')
  const dialog = await newEvent(page)
  await fill(dialog, {
    title: 'EVT-035 where',
    start: ['2028-10-03', '09:00'],
    end: ['2028-10-03', '11:00'],
    location: 'Room 12, map https://example.org/m?f=1',
  })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const ev = box(page, 'EVT-035 where')
  await expect(ev.locator('.event-where')).toContainText('Room 12')
  await ev.click()
  const pop = page.getByRole('dialog', { name: 'EVT-035 where' })
  await expect(pop.locator('.popover-location')).toContainText('Room 12')
  await expect(pop.locator('.popover-location').getByRole('link')).toHaveAttribute('href', 'https://example.org/m?f=1')
  await page.keyboard.press('Escape')
  await page.keyboard.press('a')
  await expect(page.locator('.agenda-event', { hasText: 'EVT-035 where' })).toContainText('Room 12')
  await page.keyboard.press('/')
  const search = page.getByRole('searchbox', { name: 'Search calendar' })
  await search.fill('EVT-035')
  await expect(
    page.getByRole('region', { name: 'Search results' }).getByRole('button', { name: /EVT-035 where/ }),
  ).toContainText('Room 12')
})

test('WM-EVT-046: Description is saved; the popover shows its first 6 lines and the rest on request', async ({
  page,
}) => {
  await login(page, '#/calendar/week/2028-10-09')
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`)
  await makeEvent(page, 'EVT-046 notes', '2028-10-10', '09:00', {
    description: [...lines.slice(0, 5), 'see https://example.org/doc', ...lines.slice(5)].join('\n'),
  })
  const [stored] = await eventsTitled(ALICE, 'EVT-046 notes')
  expect(stored?.description).toContain('line 10')
  await box(page, 'EVT-046 notes').click()
  const text = page.locator('.event-popover .popover-description')
  await expect(text).toContainText('line 5')
  await expect(text.getByRole('link')).toHaveAttribute('href', 'https://example.org/doc')
  await expect(text).not.toContainText('line 6')
  await text.getByRole('button').click()
  await expect(text).toContainText('line 10')
})
