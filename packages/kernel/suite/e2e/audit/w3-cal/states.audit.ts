import type { Page, Route } from '@playwright/test'
import { suiteLogin } from '../../webmail/phone.ts'
import { evidence, removeStored } from './helpers-c.ts'
import { ALICE, expect, storedEvents, test, unique } from './support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const status = (page: Page) => page.locator('.calendar')
const toast = (page: Page) => page.getByRole('status').filter({ hasText: /\S/ })
const sendsCall = (route: Route, method: string): boolean => (route.request().postData() ?? '').includes(`"${method}"`)

test('WM-CAL-002: without the calendars capability there is no tab, no g c, no invitation card, no Invite item', async ({
  page,
  open,
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'the session is answered through page.route')
  const baseline = await browser.newContext({ timezoneId: 'Europe/London', locale: 'en-GB' })
  const control = await baseline.newPage()
  await suiteLogin(control, 'chromium', ALICE, '')
  await expect(control.getByRole('tab', { name: 'Calendar' })).toBeVisible()
  await control.getByLabel('Search mail').fill('subject:"Invitation: Planning"')
  await control.locator('.row', { has: control.locator('.subject', { hasText: /^Invitation: Planning$/ }) }).click()
  await expect(control.getByRole('region', { name: 'Invitation' })).toBeVisible()
  await control.locator('.message-head').click({ button: 'right' })
  await expect(control.getByRole('menuitem', { name: 'Invite to an event' })).toBeVisible()
  await baseline.close()

  const calendars = 'urn:ietf:params:jmap:calendars'
  await page.route(/\/(?:\.well-known\/jmap|jmap\/session)$/, async (route) => {
    const res = await route.fetch()
    const session = (await res.json()) as {
      capabilities: Record<string, unknown>
      primaryAccounts: Record<string, string>
      accounts: Record<string, { accountCapabilities: Record<string, unknown> }>
    }
    delete session.capabilities[calendars]
    delete session.primaryAccounts[calendars]
    for (const account of Object.values(session.accounts)) delete account.accountCapabilities[calendars]
    await route.fulfill({ response: res, json: session })
  })
  await open()
  await expect(page.getByRole('tab', { name: 'Mail' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Contacts' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Calendar' })).toHaveCount(0)
  await page.getByLabel('Search mail').fill('subject:"Invitation: Planning"')
  await page.locator('.row', { has: page.locator('.subject', { hasText: /^Invitation: Planning$/ }) }).click()
  await expect(page.locator('.thread-subject')).toHaveText('Invitation: Planning')
  await expect(page.getByRole('region', { name: 'Invitation' })).toHaveCount(0)
  await page.locator('.message-head').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Write to' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Invite to an event' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('g')
  await page.keyboard.press('c')
  await expect(page).not.toHaveURL(/#\/calendar/)
})

test('WM-CAL-006: while Calendar/get is outstanding the calendar is loading and empty; then ready', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Loading')
  await seed.event({ title: name, start: '2030-01-15T10:00' })
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(/\/jmap\/api$/, async (route) => {
    if (sendsCall(route, 'Calendar/get')) await gate
    await route.fallback()
  })
  try {
    await open('#/calendar/week/2030-01-15')
    await expect(status(page)).toHaveAttribute('data-status', 'loading')
    await expect(page.locator('.cal-col')).toHaveCount(7)
    await expect(page.locator('.event-box')).toHaveCount(0)
    await expect(page.locator('.cal-item')).toHaveCount(0)
  } finally {
    release()
  }
  await expect(status(page)).toHaveAttribute('data-status', 'ready')
  await expect(page.locator(`.event-box[data-event="${name}"]`)).toBeVisible()
})

test('WM-CAL-007: a failed Calendar/get leaves an error state, an error toast and an empty grid', async ({
  page,
  open,
  seed,
  watch,
}) => {
  const name = unique('Failing')
  await seed.event({ title: name, start: '2030-01-15T10:00' })
  watch.allow(/response 500|console: Failed to load resource.*500/)
  await page.route(/\/jmap\/api$/, async (route) => {
    if (sendsCall(route, 'Calendar/get')) return route.fulfill({ status: 500, body: 'calendar store down' })
    await route.fallback()
  })
  await open('#/calendar/week/2030-01-15')
  await expect(status(page)).toHaveAttribute('data-status', 'error')
  await expect(toast(page)).toContainText('HTTP 500: calendar store down')
  await expect(page.locator('.event-box')).toHaveCount(0)
  await expect(page.locator('.cal-item')).toHaveCount(0)
})

test('WM-CAL-007: a failed CalendarEvent/query is an error state too', async ({ page, open, watch }) => {
  watch.allow(/response 500|console: Failed to load resource.*500/)
  await page.route(/\/jmap\/api$/, async (route) => {
    if (sendsCall(route, 'CalendarEvent/query')) return route.fulfill({ status: 500, body: 'event index down' })
    await route.fallback()
  })
  await open('#/calendar/week/2030-01-15')
  await expect(status(page)).toHaveAttribute('data-status', 'error')
  await expect(toast(page)).toContainText('HTTP 500: event index down')
  await expect(page.locator('.event-box')).toHaveCount(0)
})

test('WM-CAL-007: going offline before opening Calendar is an error state with the network sentence', async ({
  page,
  open,
  watch,
}) => {
  watch.allow(/requestfailed|ERR_INTERNET_DISCONNECTED/)
  await open('')
  await expect(page.getByRole('tab', { name: 'Calendar' })).toBeVisible()
  await page.context().setOffline(true)
  await page.evaluate(() => {
    location.hash = '#/calendar/week/2030-01-15'
  })
  await expect(status(page)).toHaveAttribute('data-status', 'error')
  await expect(toast(page)).toContainText('Cannot reach the server')
  await expect(page.locator('.event-box')).toHaveCount(0)
  await page.context().setOffline(false)
})

async function fillNewEvent(page: Page, name: string, day: string) {
  await page.keyboard.press('c')
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await dialog.getByLabel('Title').fill(name)
  await dialog.getByLabel('Starts').fill(day)
  await dialog.getByLabel('Start time').fill('10:00')
  await dialog.getByLabel('Ends', { exact: true }).fill(day)
  await dialog.getByLabel('End time').fill('11:00')
  return dialog
}

test('WM-CAL-118: offline, saving an event fails inside the dialog; the dialog stays open and online it saves', async ({
  page,
  open,
  watch,
}) => {
  const name = unique('Offline save')
  watch.allow(/requestfailed|ERR_INTERNET_DISCONNECTED/)
  try {
    await open('#/calendar/week/2030-02-12')
    await expect(status(page)).toHaveAttribute('data-status', 'ready')
    const dialog = await fillNewEvent(page, name, '2030-02-12')
    await page.context().setOffline(true)
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog.getByRole('alert')).toHaveText(/\S/)
    await expect(dialog).toBeVisible()
    await page.context().setOffline(false)
    expect(await storedEvents(ALICE, { text: name })).toHaveLength(0)
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
    await expect(page.locator(`.event-box[data-event="${name}"]`)).toBeVisible()
    expect(await storedEvents(ALICE, { text: name })).toHaveLength(1)
  } finally {
    await removeStored(name)
  }
})

test('WM-CAL-118: the offline failure in the dialog reads like the same failure in a toast', async ({
  page,
  open,
  watch,
}) => {
  test.fail(
    true,
    'BUG w3-cal-60: the event dialog shows the browser text "Failed to fetch" when offline, not the app sentence',
  )
  watch.allow(/requestfailed|ERR_INTERNET_DISCONNECTED/)
  await open('#/calendar/week/2030-02-12')
  await expect(status(page)).toHaveAttribute('data-status', 'ready')
  const dialog = await fillNewEvent(page, unique('Offline words'), '2030-02-12')
  await page.context().setOffline(true)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toHaveText(/\S/)
  await evidence(page, 'w3-cal-60')
  await expect(dialog.getByRole('alert')).toHaveText('Cannot reach the server')
  await page.context().setOffline(false)
})
