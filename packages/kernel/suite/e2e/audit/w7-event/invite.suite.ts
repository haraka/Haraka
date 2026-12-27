import {
  ALICE,
  BOB,
  box,
  createEvent,
  eventsTitled,
  expect,
  type Json,
  jmap,
  login,
  makeEvent,
  openEdit,
  accountOf,
  sharedCalendar,
  test,
} from './support.ts'

const READ = { mayReadItems: true }
const EDIT = { mayReadItems: true, mayWriteAll: true, mayWriteOwn: true, mayUpdatePrivate: true, mayRSVP: true }

test.describe('invited event', () => {
  test.describe.configure({ mode: 'serial' })
  const title = 'EVT-059 invited'

  test('WM-EVT-039 / WM-EVT-040: an invited user sees the organiser, no send box and no video call box', async ({
    page,
    browser,
  }) => {
    await login(page, '#/calendar/week/2030-08-05')
    await makeEvent(page, title, '2030-08-06', '09:00', { participants: 'Bob Builder <bob@suite.test>' })
    await expect(box(page, title)).toBeVisible()
    const bob = await (await browser.newContext({ timezoneId: 'Europe/London', locale: 'en-GB' })).newPage()
    try {
      await login(bob, '#/calendar/week/2030-08-05', BOB)
      const edit = await openEdit(bob, box(bob, title))
      await expect(edit).toContainText(/Organiser: .*alice@suite\.test/)
      await expect(edit.getByLabel('Send invitations and updates to participants')).toHaveCount(0)
      await expect(edit.getByRole('checkbox', { name: 'Add video call' })).toHaveCount(0)
    } finally {
      await bob.context().close()
    }
  })

  test('WM-EVT-059: the invited user answers from the dialog: Going? Yes / Maybe / No at the top; a click answers and closes', async ({
    browser,
  }) => {
    const bob = await (await browser.newContext({ timezoneId: 'Europe/London', locale: 'en-GB' })).newPage()
    try {
      await login(bob, '#/calendar/week/2030-08-05', BOB)
      const edit = await openEdit(bob, box(bob, title))
      const going = edit.getByRole('group', { name: 'Going?' })
      await expect(going.getByRole('button')).toHaveText(['Yes', 'Maybe', 'No'])
      // first thing in the form
      expect(await edit.locator('form').evaluate((f) => f.firstElementChild?.matches('fieldset.rsvp'))).toBe(true)
      await going.getByRole('button', { name: 'Maybe' }).click()
      await expect(edit).toBeHidden()
      await expect(bob.getByRole('status')).toContainText('Reply sent: Maybe')
      const again = await openEdit(bob, box(bob, title))
      await expect(again.getByRole('group', { name: 'Going?' }).getByRole('button', { name: 'Maybe' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      await again.getByRole('group', { name: 'Going?' }).getByRole('button', { name: 'Yes' }).click()
      await expect(again).toBeHidden()
      await expect(bob.getByRole('status')).toContainText('Reply sent: Accepted')
    } finally {
      await bob.context().close()
    }
  })

  test('WM-EVT-041: the organiser dialog lists the Replies: "<name> · <status>"', async ({ page }) => {
    await login(page, '#/calendar/week/2030-08-05')
    const edit = await openEdit(page, box(page, title))
    const replies = edit.getByRole('list', { name: 'Replies' })
    await expect(replies.getByRole('listitem').filter({ hasText: 'Bob Builder' })).toHaveText(
      /Bob Builder\s*· Accepted/,
    )
    await expect(replies.getByRole('listitem').filter({ hasText: 'alice' })).toHaveCount(1)
  })
})

test('WM-EVT-060: an event of a read-only shared calendar opens without Save, Delete or a way to keep edits', async ({
  page,
}) => {
  await sharedCalendar(BOB, ALICE, 'EVT-060 read only', READ)
  const rw = await sharedCalendar(BOB, ALICE, 'EVT-060 editable', EDIT)
  const bobAccount = await accountOf(BOB)
  const calendars = ((await jmap(BOB, [['Calendar/get', { ids: null }]]))[0] as Json).list as Json[]
  const ro = calendars.find((c) => c.name === 'EVT-060 read only')?.id as string
  await createEvent(BOB, {
    title: 'EVT-060 shared event',
    start: '2030-09-03T09:00:00',
    timeZone: 'Europe/London',
    calendarIds: { [ro]: true },
  })
  await createEvent(BOB, {
    title: 'EVT-060 editable event',
    start: '2030-09-03T11:00:00',
    timeZone: 'Europe/London',
    calendarIds: { [rw]: true },
  })
  await login(page, '#/calendar/week/2030-09-02')
  const group = page.getByRole('region', { name: BOB.username })
  await group.getByRole('button', { name: 'EVT-060 read only' }).click()
  await expect(page).toHaveURL(new RegExp(`#/account/${bobAccount}/calendar/week`))
  await page.goto(`/webmail/#/account/${bobAccount}/calendar/week/2030-09-02`)
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  const ev = box(page, 'EVT-060 shared event')
  await ev.click()
  const popover = page.locator('.event-popover')
  await expect(popover.getByRole('button', { name: 'Delete' })).toHaveCount(0)
  await popover.getByRole('button', { name: 'Open' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit event' })
  await expect(dialog.getByLabel('Title')).toHaveValue('EVT-060 shared event')
  test.info().annotations.push({
    type: 'observation',
    description: `Title is editable in the read-only dialog: ${await dialog.getByLabel('Title').isEditable()}`,
  })
  await expect(dialog.getByRole('button', { name: 'Save' })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Delete' })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(await eventsTitled(BOB, 'EVT-060 shared event')).toHaveLength(1)
})

test('WM-EVT-004: in a shared account the Calendar select lists the writable calendars only', async ({ page }) => {
  await sharedCalendar(BOB, ALICE, 'EVT-004 shared read only', READ)
  await sharedCalendar(BOB, ALICE, 'EVT-004 shared editable', EDIT)
  const bobAccount = await accountOf(BOB)
  await login(page, `#/account/${bobAccount}/calendar/week/2030-09-09`)
  await page.keyboard.press('c')
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog).toBeVisible()
  const names = await dialog.getByLabel('Calendar').locator('option').allTextContents()
  expect(names).toContain('EVT-004 shared editable')
  expect(names).not.toContain('EVT-004 shared read only')
})
