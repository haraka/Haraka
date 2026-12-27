import { expect, type Page } from '@playwright/test'
import { enqueue, openView, shapedServer, unique } from './support/ops.ts'

const { test, suite } = shapedServer()

const overrides = (page: Page) => page.getByRole('table', { name: 'Live overrides' })
const form = (page: Page) => page.getByRole('region', { name: 'Add an override' })

async function add(
  page: Page,
  f: {
    action: string
    source?: string
    site?: string
    connections?: string
    messageRate?: string
    connectionRate?: string
    duration?: string
    reason?: string
  },
) {
  await form(page).getByLabel('Override').selectOption(f.action)
  if (f.source)
    await form(page)
      .getByRole('combobox', { name: /^Source/ })
      .selectOption(f.source)
  if (f.site) await form(page).getByLabel('Site', { exact: true }).fill(f.site)
  if (f.connections) await form(page).getByLabel('Max connections').fill(f.connections)
  if (f.messageRate) await form(page).getByLabel('Max message rate').fill(f.messageRate)
  if (f.connectionRate) await form(page).getByLabel('Max connection rate').fill(f.connectionRate)
  if (f.duration) await form(page).getByLabel('For').selectOption(f.duration)
  if (f.reason) await form(page).getByLabel('Reason').fill(f.reason)
  await form(page).getByRole('button', { name: 'Add override' }).click()
}

test('AD-SHP-001: the overrides table names the override, its scope, limits, origin, reason and end', async ({
  page,
}) => {
  await openView(page, suite(), 'shaping')
  await expect(page.getByText('No live overrides.')).toBeVisible()
  await add(page, {
    action: 'throttle',
    source: 'ip1',
    site: 'yahoo',
    connections: '3',
    messageRate: '50/m',
    connectionRate: '5/s',
    duration: '1d',
    reason: 'Yahoo TS04',
  })
  await expect(overrides(page).getByRole('columnheader')).toHaveText([
    'Override',
    'Applies to',
    'Limits',
    'Origin',
    'Reason',
    'Ends',
    'Actions',
  ])
  const row = overrides(page).locator('tbody tr')
  await expect(row).toHaveCount(1)
  await expect(row.locator('th')).toHaveText('Throttle path')
  await expect(row.locator('td').nth(0)).toHaveText('ip1 → yahoo')
  await expect(row.locator('td').nth(1)).toHaveText('connections 3, connection rate 5/s, message rate 50/min')
  await expect(row.locator('td').nth(2)).toHaveText('Operator')
  await expect(row.locator('td').nth(3)).toHaveText('Yahoo TS04')
  await expect(row.locator('td').nth(4)).toHaveText(/^in 2[34] h$|^in 1 d$/)
  await expect(row.getByRole('button', { name: 'Clear' })).toBeVisible()
  await row.getByRole('button', { name: 'Clear' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('No live overrides.')).toBeVisible()
})

test('AD-SHP-002: a throttle takes the limits as typed and refuses a bad rate or none', async ({ page, errors }) => {
  errors.allow(/400/)
  await openView(page, suite(), 'shaping')
  await add(page, { action: 'throttle', source: 'ip2', site: 'google' })
  await expect(page.getByRole('alert')).toContainText('a throttle sets at least one limit')
  await add(page, { action: 'throttle', source: 'ip2', site: 'google', messageRate: 'fast' })
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByText('No live overrides.')).toBeVisible()
  await expect(form(page).getByLabel('Site', { exact: true })).toHaveAttribute('required', '')
  const request = page.waitForRequest((r) => r.url().endsWith('/outbound/shaping/overrides') && r.method() === 'POST')
  await add(page, {
    action: 'throttle',
    source: 'ip2',
    site: 'google',
    messageRate: '100/m',
    connectionRate: '10/s',
    connections: '2',
    duration: '15m',
    reason: 'x',
  })
  expect((await request).postDataJSON()).toEqual({
    action: 'throttle',
    duration: '15m',
    source: 'ip2',
    site: 'google',
    reason: 'x',
    max_connections: 2,
    max_message_rate: '100/m',
    max_connection_rate: '10/s',
  })
  await expect(page.getByRole('status').filter({ hasText: /^Throttle path: ip2 → google until .* UTC$/ })).toBeVisible()
  await expect(overrides(page).locator('tbody tr')).toHaveCount(1)
  await overrides(page).getByRole('button', { name: 'Clear' }).click()
  await overrides(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('No live overrides.')).toBeVisible()
})

test('AD-SHP-003: suspend path, suspend site and quarantine source send only their own fields', async ({ page }) => {
  await openView(page, suite(), 'shaping')
  const post = () =>
    page.waitForRequest((r) => r.url().endsWith('/outbound/shaping/overrides') && r.method() === 'POST')
  await expect(form(page).getByLabel('Override').locator('option')).toHaveText([
    'Throttle path',
    'Suspend path',
    'Suspend site',
    'Quarantine source',
  ])

  let request = post()
  await add(page, { action: 'suspend', source: 'ip1', site: 'microsoft', duration: '1h', reason: 'blocked' })
  expect((await request).postDataJSON()).toEqual({
    action: 'suspend',
    duration: '1h',
    source: 'ip1',
    site: 'microsoft',
    reason: 'blocked',
  })
  await expect(page.getByRole('status').filter({ hasText: /^Suspend path: ip1 → microsoft until/ })).toBeVisible()

  await form(page).getByLabel('Override').selectOption('suspend_site')
  await expect(form(page).getByRole('combobox', { name: /^Source/ })).toHaveCount(0)
  request = post()
  await add(page, { action: 'suspend_site', site: 'aol', duration: '1d' })
  expect((await request).postDataJSON()).toEqual({ action: 'suspend_site', duration: '1d', site: 'aol' })
  await expect(page.getByRole('status').filter({ hasText: /^Suspend site: every source → aol until/ })).toBeVisible()

  await form(page).getByLabel('Override').selectOption('suspend_source')
  await expect(form(page).getByLabel('Site', { exact: true })).toHaveCount(0)
  // the Source select offers the configured sources and no 'every source'
  await expect(
    form(page)
      .getByRole('combobox', { name: /^Source/ })
      .locator('option'),
  ).toHaveText(['ip1', 'ip2', 'ip3', 'ip4'])
  request = post()
  await add(page, { action: 'suspend_source', source: 'ip4', duration: '7d' })
  expect((await request).postDataJSON()).toEqual({ action: 'suspend_source', duration: '7d', source: 'ip4' })
  await expect(page.getByRole('status').filter({ hasText: /^Quarantine source: ip4 → every site until/ })).toBeVisible()

  const rows = overrides(page).locator('tbody tr')
  await expect(rows).toHaveCount(3)
  await expect(rows.filter({ hasText: 'Suspend path' }).locator('td').nth(0)).toHaveText('ip1 → microsoft')
  await expect(rows.filter({ hasText: 'Suspend site' }).locator('td').nth(0)).toHaveText('every source → aol')
  await expect(rows.filter({ hasText: 'Quarantine source' }).locator('td').nth(0)).toHaveText('ip4 → every site')
  await expect(rows.filter({ hasText: 'Quarantine source' }).locator('td').nth(1)).toHaveText('—')
  // clearing each says what ended
  for (const [kind, text] of [
    ['Suspend path', 'Cleared suspend path for ip1 → microsoft'],
    ['Suspend site', 'Cleared suspend site for every source → aol'],
    ['Quarantine source', 'Cleared quarantine source for ip4 → every site'],
  ] as const) {
    const row = rows.filter({ hasText: kind })
    await row.getByRole('button', { name: 'Clear' }).click()
    await row.getByRole('button', { name: 'Confirm' }).click()
    await expect(page.getByRole('status').filter({ hasText: text })).toBeVisible()
  }
  await expect(page.getByText('No live overrides.')).toBeVisible()
})

test('AD-SHP-004: Clear asks first and the row goes on Confirm only', async ({ page }) => {
  await openView(page, suite(), 'shaping')
  await add(page, { action: 'suspend', source: 'ip2', site: 'google', duration: '15m' })
  const row = overrides(page).locator('tbody tr')
  await row.getByRole('button', { name: 'Clear' }).click()
  await expect(row).toContainText('End this override for ip2 → google now?')
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(row).toHaveCount(1)
  await row.getByRole('button', { name: 'Clear' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Cleared suspend path for ip2 → google' })).toBeVisible()
  await expect(page.getByText('No live overrides.')).toBeVisible()
})

test('AD-SHP-005: an override made by a shaping rule names the rule and the operator can clear it', async ({
  page,
}) => {
  const domain = `${unique('g')}.defer.test`
  // the provider answers 421 4.7.28 to both recipients: the rule `default/1` throttles the path of each source
  for (const n of [1, 2])
    await enqueue(suite().url, { from: 'rl@audit.example', pool: 'bulk', rcpts: [`slow-${n}@${domain}`] })
  await openView(page, suite(), 'shaping')
  const rows = overrides(page).locator('tbody tr')
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(rows.first()).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 30_000 })
  const row = rows.first()
  await expect(row.locator('th')).toHaveText('Throttle path')
  await expect(row.locator('td').nth(0)).toHaveText(/^ip[12] → relay:127\.0\.0\.1:\d+$/)
  await expect(row.locator('td').nth(1)).toHaveText('connections 1')
  await expect(row.locator('td').nth(2)).toHaveText('default/1')
  await expect(row.locator('td').nth(3)).toContainText('421 4.7.28')
  await expect(row.locator('td').nth(4)).toHaveText(/^in (5\d|60) min$|^in 1 h$/)
  while ((await rows.count()) > 0) {
    const n = await rows.count()
    await rows.first().getByRole('button', { name: 'Clear' }).click()
    await rows.first().getByRole('button', { name: 'Confirm' }).click()
    await expect(rows).toHaveCount(n - 1)
  }
  await expect(page.getByText('No live overrides.')).toBeVisible()
})
