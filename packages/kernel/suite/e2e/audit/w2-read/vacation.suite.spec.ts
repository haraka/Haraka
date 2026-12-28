import type { Locator } from '@playwright/test'
import { suiteTest as test, expect } from './fixtures.ts'
import { ALICE, accountId, jmap, loginSuite, openTab } from './suite.ts'

const base = () => process.env.W2_SUITE_URL as string
const TAB = '/webmail/#/settings/vacation'

test.describe.configure({ mode: 'serial' })
test.use({ timezoneId: 'Europe/Berlin' })

interface Vacation {
  isEnabled: boolean
  fromDate: string | null
  toDate: string | null
  subject: string | null
  textBody: string | null
}

async function stored(): Promise<Vacation> {
  const id = await accountId(base(), ALICE)
  const [[, res]] = await jmap(base(), ALICE, [['VacationResponse/get', { accountId: id }, 'v']])
  return res.list[0] as Vacation
}

/** Playwright's `fill('')` leaves WebKit's date editor half-cleared, so the browser blocks the submit; a retyped input starts clean. */
const clearDate = (field: Locator) =>
  field.evaluate((el: HTMLInputElement) => {
    el.type = 'text'
    el.value = ''
    el.type = 'datetime-local'
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })

/** Starts from a state with a value in every field. */
async function seed(patch: Partial<Vacation>): Promise<void> {
  const id = await accountId(base(), ALICE)
  const [[, res]] = await jmap(base(), ALICE, [
    [
      'VacationResponse/set',
      {
        accountId: id,
        update: {
          singleton: {
            isEnabled: false,
            fromDate: '2026-11-01T10:00:00Z',
            toDate: '2026-11-02T10:00:00Z',
            subject: 'Seed subject',
            textBody: 'Seed text',
            ...patch,
          },
        },
      },
      's',
    ],
  ])
  if (res.notUpdated?.singleton) throw new Error(`seed refused: ${JSON.stringify(res.notUpdated)}`)
}

test.beforeEach(async () => seed({}))

const form = (page: import('@playwright/test').Page) => page.getByRole('form', { name: 'Vacation response' })

test('WM-VAC-001: the Vacation response tab has the enable box, the dates, the subject and the message', async ({
  page,
  browserName,
}) => {
  await loginSuite(page, browserName)
  await openTab(page, 'Vacation response', '#/settings/vacation')
  const f = form(page)
  await expect(f.getByLabel('Send an automatic reply')).not.toBeChecked()
  await expect(f.getByLabel('From')).toHaveAttribute('type', 'datetime-local')
  await expect(f.getByLabel('Until')).toHaveAttribute('type', 'datetime-local')
  await expect(f.getByLabel('Subject')).toHaveAttribute('placeholder', 'Out of office')
  await expect(f.getByLabel('Message')).toHaveAttribute('rows', '6')
  await expect(f.getByRole('button', { name: 'Save' })).toBeVisible()
})

test('WM-VAC-003: Loading… shows until the vacation response arrives', async ({ page, browserName }) => {
  await loginSuite(page, browserName)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/api', async (route) => {
    if (route.request().postData()?.includes('VacationResponse/get')) await gate
    return route.fallback()
  })
  await page.goto(TAB)
  await expect(page.getByText('Loading…', { exact: true })).toBeVisible()
  await expect(form(page)).toHaveCount(0)
  release()
  await expect(form(page)).toBeVisible()
  await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0)
})

test('WM-VAC-004: a vacation response that cannot be read shows the error and no form', async ({
  page,
  browserName,
}) => {
  await loginSuite(page, browserName)
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, unknown, string][] }
    const call = body.methodCalls.find((c) => c[0] === 'VacationResponse/get')
    if (call === undefined) return route.fallback()
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        methodResponses: [['error', { type: 'serverFail', description: 'The vacation store is down' }, call[2]]],
        sessionState: 'x',
      }),
    })
  })
  await page.goto(TAB)
  await expect(page.getByText('The vacation store is down')).toBeVisible()
  await expect(form(page)).toHaveCount(0)
})

test('WM-VAC-005: on, with a subject, a message and an end date, saves', async ({ page, browserName }) => {
  await loginSuite(page, browserName)
  await page.goto(TAB)
  const f = form(page)
  await f.getByLabel('Send an automatic reply').check()
  await f.getByLabel('Subject').fill('Out until Monday')
  await f.getByLabel('Message').fill('I will reply when I am back.')
  await f.getByLabel('Until').fill('2026-12-07T09:00')
  await clearDate(f.getByLabel('From'))
  await f.getByRole('button', { name: 'Save' }).click()
  await expect(f.getByText('Saved')).toBeVisible()
  expect(await stored()).toMatchObject({ isEnabled: true, subject: 'Out until Monday', toDate: '2026-12-07T08:00:00Z' })
})

test('WM-VAC-006: the dates are stored in UTC and shown again in local time (Europe/Berlin)', async ({
  page,
  browserName,
}) => {
  await loginSuite(page, browserName)
  await page.goto(TAB)
  const f = form(page)
  await f.getByLabel('Send an automatic reply').check()
  await f.getByLabel('Subject').fill('Out until Monday')
  await f.getByLabel('Message').fill('I will reply when I am back.')
  await f.getByLabel('From').fill('2026-12-01T18:30')
  await f.getByLabel('Until').fill('2026-12-07T09:00')
  await f.getByRole('button', { name: 'Save' }).click()
  await expect(f.getByText('Saved')).toBeVisible()
  expect(await stored()).toMatchObject({
    isEnabled: true,
    subject: 'Out until Monday',
    textBody: 'I will reply when I am back.',
    fromDate: '2026-12-01T17:30:00Z',
    toDate: '2026-12-07T08:00:00Z',
  })
  await page.reload()
  await expect(form(page).getByLabel('Until')).toHaveValue('2026-12-07T09:00')
  await expect(form(page).getByLabel('From')).toHaveValue('2026-12-01T18:30')
  await expect(form(page).getByLabel('Send an automatic reply')).toBeChecked()
})

test('WM-VAC-007: the From date is stored in UTC and shown again in local time', async ({ page, browserName }) => {
  await loginSuite(page, browserName)
  await page.goto(TAB)
  await form(page).getByLabel('From').fill('2026-12-01T18:30')
  // the seeded end is in November: a response cannot end before it starts
  await form(page).getByLabel('Until').fill('2026-12-08T18:30')
  await form(page).getByRole('button', { name: 'Save' }).click()
  await expect(form(page).getByText('Saved')).toBeVisible()
  expect((await stored()).fromDate).toBe('2026-12-01T17:30:00Z')
  await page.reload()
  await expect(form(page).getByLabel('From')).toHaveValue('2026-12-01T18:30')
})

test('WM-VAC-008: turning it off keeps the text and the dates', async ({ page, browserName }) => {
  await seed({
    isEnabled: true,
    subject: 'Away',
    textBody: 'Gone fishing',
    fromDate: '2026-12-01T10:00:00Z',
    toDate: '2026-12-08T10:00:00Z',
  })
  await loginSuite(page, browserName)
  await page.goto(TAB)
  await form(page).getByLabel('Send an automatic reply').uncheck()
  await form(page).getByRole('button', { name: 'Save' }).click()
  await expect(form(page).getByText('Saved')).toBeVisible()
  expect(await stored()).toMatchObject({
    isEnabled: false,
    subject: 'Away',
    textBody: 'Gone fishing',
    fromDate: '2026-12-01T10:00:00Z',
    toDate: '2026-12-08T10:00:00Z',
  })
})

test('WM-VAC-009: emptying both dates stores none', async ({ page, browserName }) => {
  await seed({ isEnabled: true, fromDate: '2026-12-01T10:00:00Z', toDate: '2026-12-08T10:00:00Z' })
  await loginSuite(page, browserName)
  await page.goto(TAB)
  await clearDate(form(page).getByLabel('From'))
  await clearDate(form(page).getByLabel('Until'))
  await form(page).getByRole('button', { name: 'Save' }).click()
  await expect(form(page).getByText('Saved')).toBeVisible()
  expect(await stored()).toMatchObject({ isEnabled: true, fromDate: null, toDate: null })
})

test('WM-VAC-010: an empty subject and message are stored as none', async ({ page, browserName }) => {
  await seed({ isEnabled: true, subject: 'Away', textBody: 'Gone fishing' })
  await loginSuite(page, browserName)
  await page.goto(TAB)
  await form(page).getByLabel('Subject').fill('')
  await form(page).getByLabel('Message').fill('')
  await form(page).getByRole('button', { name: 'Save' }).click()
  await expect(form(page).getByText('Saved')).toBeVisible()
  expect(await stored()).toMatchObject({ isEnabled: true, subject: null, textBody: null })
})

test('WM-VAC-011: a save the server refuses shows its text and keeps what was typed', async ({ page, browserName }) => {
  await loginSuite(page, browserName)
  await page.goto(TAB)
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, { accountId: string }, string][] }
    const call = body.methodCalls.find((c) => c[0] === 'VacationResponse/set')
    if (call === undefined) return route.fallback()
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        methodResponses: [
          [
            'VacationResponse/set',
            {
              accountId: call[1].accountId,
              oldState: '1',
              newState: '1',
              notUpdated: { singleton: { type: 'serverFail', description: 'The sieve script was refused' } },
            },
            call[2],
          ],
        ],
        sessionState: 'x',
      }),
    })
  })
  await form(page).getByLabel('Subject').fill('Typed and kept')
  await form(page).getByRole('button', { name: 'Save' }).click()
  await expect(form(page).locator('[aria-live=polite]')).toContainText('The sieve script was refused')
  await expect(form(page).getByText('Saved')).toHaveCount(0)
  await expect(form(page).getByLabel('Subject')).toHaveValue('Typed and kept')
})
