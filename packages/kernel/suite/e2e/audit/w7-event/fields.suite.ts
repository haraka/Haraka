import {
  ALICE,
  BOB,
  box,
  createEvent,
  eventOf,
  eventsTitled,
  expect,
  fill,
  type Json,
  login,
  makeEvent,
  newEvent,
  openEdit,
  test,
} from './support.ts'

const MINUTES = [
  'At the start',
  '5 minutes before',
  '10 minutes before',
  '15 minutes before',
  '30 minutes before',
  '1 hour before',
  '2 hours before',
  '1 day before',
  '2 days before',
  '1 week before',
]

test('WM-EVT-030: Add alert adds "Alert 1" with the first unused choice, then the next', async ({ page }) => {
  await login(page, '#/calendar/week/2029-10-01')
  const dialog = await newEvent(page)
  await expect(dialog.getByLabel('Alert 1')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Add alert' }).click()
  await expect(dialog.getByLabel('Alert 1')).toHaveValue('0')
  await expect(dialog.getByLabel('Alert 1').locator('option:checked')).toHaveText('At the start')
  expect(await dialog.getByLabel('Alert 1').locator('option').allTextContents()).toEqual(MINUTES)
  await dialog.getByRole('button', { name: 'Add alert' }).click()
  await expect(dialog.getByLabel('Alert 2').locator('option:checked')).toHaveText('5 minutes before')
})

test('WM-EVT-031: two alerts set to the same time collapse to one row, stored once', async ({ page }) => {
  await login(page, '#/calendar/week/2029-10-08')
  const dialog = await newEvent(page)
  await fill(dialog, { title: 'EVT-031 twice', start: ['2029-10-09', '09:00'], end: ['2029-10-09', '10:00'] })
  await dialog.getByRole('button', { name: 'Add alert' }).click()
  await dialog.getByLabel('Alert 1').selectOption('15')
  await dialog.getByRole('button', { name: 'Add alert' }).click()
  await expect(dialog.getByLabel('Alert 2')).toHaveValue('0')
  await dialog.getByLabel('Alert 2').selectOption('15')
  await expect(dialog.getByLabel('Alert 2')).toHaveCount(0)
  await expect(dialog.getByLabel('Alert 1')).toHaveValue('15')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const [stored] = await eventsTitled(ALICE, 'EVT-031 twice')
  expect(Object.values(stored?.alerts ?? {}).map((a) => (a as Json).trigger.offset)).toEqual(['-PT15M'])
})

test('WM-EVT-032: Remove takes the alert out of the form and of the saved event', async ({ page }) => {
  await login(page, '#/calendar/week/2029-10-15')
  await createEvent(ALICE, {
    title: 'EVT-032 removed',
    start: '2029-10-16T09:00:00',
    timeZone: 'Europe/London',
    alerts: { a1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' } } },
  })
  await page.reload()
  const edit = await openEdit(page, box(page, 'EVT-032 removed'))
  await expect(edit.getByLabel('Alert 1')).toHaveValue('10')
  await edit.getByRole('button', { name: 'Remove' }).click()
  await expect(edit.getByLabel('Alert 1')).toHaveCount(0)
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(edit).toBeHidden()
  await expect
    .poll(async () => Object.keys((await eventsTitled(ALICE, 'EVT-032 removed'))[0]?.alerts ?? {}))
    .toEqual([])
})

test('WM-EVT-033: with all 10 choices used, Add alert adds nothing', async ({ page }) => {
  await login(page, '#/calendar/week/2029-10-22')
  const dialog = await newEvent(page)
  for (let i = 0; i < 10; i++) await dialog.getByRole('button', { name: 'Add alert' }).click()
  await expect(dialog.locator('.alert-row')).toHaveCount(10)
  await dialog.getByRole('button', { name: 'Add alert' }).click()
  await expect(dialog.locator('.alert-row')).toHaveCount(10)
  const shown = await dialog
    .locator('.alert-row select')
    .evaluateAll((s) => s.map((x) => (x as HTMLSelectElement).value))
  expect(new Set(shown).size).toBe(10)
  await expect(dialog.getByLabel('Alert 11')).toHaveCount(0)
})

test('WM-EVT-034: alerts the form cannot show are kept when the event is saved', async ({ page }) => {
  await login(page, '#/calendar/week/2029-10-29')
  const id = await createEvent(ALICE, {
    title: 'EVT-034 odd alerts',
    start: '2029-10-30T09:00:00',
    timeZone: 'Europe/London',
    alerts: {
      end: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', relativeTo: 'end', offset: '-PT5M' } },
      secs: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT90S' } },
      ten: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' } },
    },
  })
  await page.reload()
  const edit = await openEdit(page, box(page, 'EVT-034 odd alerts'))
  await expect(edit.locator('.alert-row')).toHaveCount(1)
  await expect(edit.getByLabel('Alert 1')).toHaveValue('10')
  await edit.getByLabel('Title').fill('EVT-034 odd alerts kept')
  await edit.getByLabel('Alert 1').selectOption('30')
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(edit).toBeHidden()
  await expect.poll(async () => (await eventOf(ALICE, id)).title).toBe('EVT-034 odd alerts kept')
  const alerts = Object.values((await eventOf(ALICE, id)).alerts ?? {}).map((a) => (a as Json).trigger as Json)
  expect(alerts).toEqual(
    expect.arrayContaining([
      { '@type': 'OffsetTrigger', relativeTo: 'end', offset: '-PT5M' },
      { '@type': 'OffsetTrigger', offset: '-PT90S' },
    ]),
  )
  expect(alerts.map((t) => t.offset).sort()).toEqual(['-PT30M', '-PT5M', '-PT90S'])
})

test('WM-EVT-036: Participants "Name <address>, address" become attendees awaiting an answer', async ({ page }) => {
  await login(page, '#/calendar/week/2029-11-05')
  await makeEvent(page, 'EVT-036 two guests', '2029-11-06', '09:00', {
    participants: 'Bob Builder <bob@suite.test>, carol@example.net',
  })
  const [stored] = await eventsTitled(ALICE, 'EVT-036 two guests')
  const guests = Object.values(stored?.participants ?? {}) as Json[]
  const mail = (p: Json): string => String(p.email ?? p.calendarAddress ?? '').replace(/^mailto:/i, '')
  const others = guests.filter((p) => mail(p) !== ALICE.username)
  expect(others.map(mail).sort()).toEqual(['bob@suite.test', 'carol@example.net'])
  expect(others.map((p) => p.participationStatus)).toEqual(['needs-action', 'needs-action'])
  expect(others.find((p) => mail(p) === 'bob@suite.test')?.name).toBe('Bob Builder')
  const edit = await openEdit(page, box(page, 'EVT-036 two guests'))
  await expect(edit.getByRole('textbox', { name: 'Participants' })).toHaveValue(/bob@suite\.test.*carol@example\.net/)
})

test('WM-EVT-037: an address that is not valid stops the save with an alert', async ({ page }) => {
  await login(page, '#/calendar/week/2029-11-12')
  const dialog = await newEvent(page)
  await fill(dialog, {
    title: 'EVT-037 bad',
    start: ['2029-11-13', '09:00'],
    end: ['2029-11-13', '10:00'],
    participants: 'bob@',
  })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('Not an email address: bob@')
  await expect(dialog).toBeVisible()
  expect(await eventsTitled(ALICE, 'EVT-037 bad')).toEqual([])
})

test('WM-EVT-038: the invitations box shows once someone else is invited; unticked, nobody is told', async ({
  page,
}) => {
  await login(page, '#/calendar/week/2029-11-19')
  const dialog = await newEvent(page)
  const send = dialog.getByLabel('Send invitations and updates to participants')
  await expect(send).toHaveCount(0)
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('Bob Builder <bob@suite.test>')
  await expect(send).toBeChecked()
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('')
  await expect(send).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  // unticked first, ticked second: when the second reached Bob, the first would have by now
  await makeEvent(page, 'EVT-038 silent', '2029-11-20', '09:00', { participants: 'bob@suite.test' }, async (d) => {
    await d.getByLabel('Send invitations and updates to participants').uncheck()
  })
  await makeEvent(page, 'EVT-038 told', '2029-11-20', '11:00', { participants: 'bob@suite.test' })
  await expect.poll(async () => (await eventsTitled(BOB, 'EVT-038 told')).length).toBe(1)
  expect(await eventsTitled(BOB, 'EVT-038 silent')).toEqual([])
  expect(await eventsTitled(ALICE, 'EVT-038 silent')).toHaveLength(1)
})
