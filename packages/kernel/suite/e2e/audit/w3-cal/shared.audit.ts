import type { Page } from '@playwright/test'
import { answerConfirm } from '../../webmail/dialog.ts'
import { ALICE, accountOf, BOB, expect, jmap, shareCalendar, storedEvents, test, unique } from './part-b-support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
const boxOf = (page: Page, title: string) => page.locator(`.event-box[data-event="${title}"]`)

/** Bob's notifications about a calendar of alice's that a test shared, gone when the test ends. */
async function forgetNotifications(calendarId: string): Promise<void> {
  const accountId = await accountOf(BOB)
  const [q] = await jmap(BOB, [['ShareNotification/query', { accountId }, 'q']])
  const ids = (q?.ids ?? []) as string[]
  if (ids.length === 0) return
  const [got] = await jmap(BOB, [['ShareNotification/get', { accountId, ids }, 'g']])
  const mine = ((got?.list ?? []) as { id: string; objectId: string }[])
    .filter((n) => n.objectId === calendarId)
    .map((n) => n.id)
  if (mine.length > 0) await jmap(BOB, [['ShareNotification/set', { accountId, destroy: mine }, 's']])
}

/** One calendar of alice's shared with bob; unshared, forgotten and deleted with the test. */
const shared = test.extend<{ shared: (level: 'read' | 'write') => Promise<{ id: string; name: string }> }>({
  shared: async ({ seed }, use) => {
    const made: string[] = []
    await use(async (level) => {
      const name = unique(`Shared ${level}`)
      const id = await seed.calendar(name)
      await shareCalendar(ALICE, id, BOB, level)
      made.push(id)
      return { id, name }
    })
    for (const id of made) await forgetNotifications(id)
  },
})

const aliceAccountHash = async (rest: string): Promise<string> => `#/account/${await accountOf(ALICE)}/calendar/${rest}`

shared(
  'WM-CAL-095: bob finds the calendar alice shared read-only under Shared calendars; it lists her events and has no New event',
  async ({ page, open, seed, shared: share }) => {
    const cal = await share('read')
    const title = unique('Alice event')
    await seed.event({ title, start: '2029-02-14T10:00', calendarId: cal.id })
    await page.clock.setFixedTime(new Date('2029-02-14T11:00:00Z'))
    await open('#/calendar', BOB)
    await ready(page)
    const group = page.getByRole('region', { name: ALICE.username })
    await expect(page.getByRole('heading', { name: 'Shared calendars' })).toBeVisible()
    await group.getByRole('button', { name: cal.name }).click()
    await expect(page).toHaveURL(new RegExp(`#/account/${await accountOf(ALICE)}/calendar/week`))
    await ready(page)
    await expect(boxOf(page, title)).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'New event', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'My calendars' }).click()
    await expect(page).toHaveURL(/#\/calendar(\/week)?$/)
    await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeVisible()
    await expect(boxOf(page, title)).toHaveCount(0)
  },
)

shared(
  'WM-CAL-047: the popover of an event in a read-only calendar offers Open, not Edit or Delete',
  async ({ page, open, seed, shared: share }) => {
    const cal = await share('read')
    const title = unique('Read only event')
    await seed.event({ title, start: '2029-02-15T10:00', calendarId: cal.id })
    await open(await aliceAccountHash('week/2029-02-15'), BOB)
    await ready(page)
    await boxOf(page, title).click()
    const popover = page.locator('.event-popover')
    await expect(popover.getByRole('button', { name: 'Open' })).toBeVisible()
    await expect(popover.getByRole('button', { name: 'Edit' })).toHaveCount(0)
    await expect(popover.getByRole('button', { name: 'Delete' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await boxOf(page, title).click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Delete…', exact: true })).toHaveCount(0)
  },
)

shared(
  'WM-CAL-062: dragging an event of a read-only calendar shows an error and the event stays',
  async ({ page, open, seed, shared: share }) => {
    const cal = await share('read')
    const title = unique('Fixed event')
    await seed.event({ title, start: '2029-02-15T10:00', calendarId: cal.id })
    await open(await aliceAccountHash('week/2029-02-15'), BOB)
    await ready(page)
    const box = boxOf(page, title)
    await expect(box).toHaveCount(1)
    const before = await box.boundingBox()
    if (before === null) throw new Error('no box')
    await page.mouse.move(before.x + before.width / 2, before.y + 5)
    await page.mouse.down()
    await page.mouse.move(before.x + before.width / 2, before.y + 30, { steps: 4 })
    await page.mouse.move(before.x + before.width / 2, before.y + 5 + 96, { steps: 4 })
    await page.mouse.up()
    await expect(page.getByRole('status')).toContainText('You can view this calendar but not change it')
    await expect.poll(async () => (await box.boundingBox())?.y).toBe(before.y)
    const [stored] = await storedEvents(ALICE, { text: title })
    expect(stored?.start).toBe('2029-02-15T10:00:00')
  },
)

/** Bob in alice's account, where the only calendar he may see is read-only. */
async function bobInReadOnlyAccount(
  page: Page,
  open: (hash: string, who: typeof BOB) => Promise<void>,
  seedEvent: () => Promise<string>,
): Promise<string> {
  const title = await seedEvent()
  await open(await aliceAccountHash('week/2029-03-14'), BOB)
  await ready(page)
  await expect(boxOf(page, title)).toHaveCount(1)
  return title
}

shared(
  'WM-CAL-077: with nothing writable there is no New event button, no Options > New event and c does nothing',
  async ({ page, open, seed, shared: share }) => {
    const cal = await share('read')
    await bobInReadOnlyAccount(page, open, async () => {
      const title = unique('Look only')
      await seed.event({ title, start: '2029-03-14T10:00', calendarId: cal.id })
      return title
    })
    await expect(page.getByRole('button', { name: 'New event', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Options' }).click()
    await expect(page.getByRole('menuitem', { name: 'Week starts on' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'New event', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('c')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  },
)

shared(
  'WM-CAL-124: pressing c in an account with no writable calendar does nothing: no dialog, no message',
  async ({ page, open, seed, shared: share }) => {
    const cal = await share('read')
    await bobInReadOnlyAccount(page, open, async () => {
      const title = unique('Look only too')
      await seed.event({ title, start: '2029-03-14T10:00', calendarId: cal.id })
      return title
    })
    await page.keyboard.press('c')
    await page.keyboard.press('c')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('status')).toHaveCount(0)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page).toHaveURL(/#\/account\/[^/]+\/calendar\/week\/2029-03-14$/)
  },
)

shared(
  'WM-CAL-096: with edit rights bob creates, edits and deletes an event in a calendar of alice from Options > New event',
  async ({ page, open, shared: share }) => {
    const cal = await share('write')
    const title = unique('Bob wrote')
    const renamed = unique('Bob rewrote')
    await open(await aliceAccountHash('week/2029-04-11'), BOB)
    await ready(page)
    await expect(page.getByRole('button', { name: 'New event', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Options' }).click()
    await page.getByRole('menuitem', { name: 'New event', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New event' })
    await expect(dialog.getByLabel('Calendar')).toHaveValue(cal.id)
    await dialog.getByLabel('Title').fill(title)
    await dialog.getByLabel('Starts', { exact: true }).fill('2029-04-11')
    await dialog.getByLabel('Start time').fill('10:00')
    await dialog.getByLabel('Ends', { exact: true }).fill('2029-04-11')
    await dialog.getByLabel('End time').fill('11:00')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
    await expect(boxOf(page, title)).toHaveCount(1)
    await expect
      .poll(async () => (await storedEvents(ALICE, { text: title })).map((e) => Object.keys(e.calendarIds)))
      .toEqual([[cal.id]])

    await boxOf(page, title).click()
    await page.locator('.event-popover').getByRole('button', { name: 'Edit' }).click()
    const edit = page.getByRole('dialog', { name: 'Edit event' })
    await edit.getByLabel('Title').fill(renamed)
    await edit.getByRole('button', { name: 'Save' }).click()
    await expect(boxOf(page, renamed)).toHaveCount(1)
    await expect.poll(async () => (await storedEvents(ALICE, { text: renamed })).length).toBe(1)
    expect(await storedEvents(ALICE, { text: title })).toEqual([])

    await boxOf(page, renamed).click()
    await page.locator('.event-popover').getByRole('button', { name: 'Delete' }).click()
    await answerConfirm(page, 'Delete')
    await expect(boxOf(page, renamed)).toHaveCount(0)
    await expect.poll(async () => (await storedEvents(ALICE, { text: renamed })).length).toBe(0)
  },
)

shared(
  'WM-CAL-096: the New event dialog of a shared account offers only the calendars bob may write',
  async ({ page, open, shared: share }) => {
    const read = await share('read')
    const write = await share('write')
    await open(await aliceAccountHash('week/2029-04-12'), BOB)
    await ready(page)
    await page.keyboard.press('c')
    const options = page.getByRole('dialog', { name: 'New event' }).getByLabel('Calendar').getByRole('option')
    await expect(options.filter({ hasText: write.name })).toHaveCount(1)
    await expect(options.filter({ hasText: read.name })).toHaveCount(0)
  },
)
