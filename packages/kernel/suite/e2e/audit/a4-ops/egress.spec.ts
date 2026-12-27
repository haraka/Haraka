import { expect, type Page } from '@playwright/test'
import { enqueue, openView, serverTest, shapedServer, unique } from './support/ops.ts'

const { test, suite, smarthost } = shapedServer()
const off = serverTest({ shaping: false })

const sources = (page: Page) => page.getByRole('table', { name: 'Egress sources' })
const source = (page: Page, name: string) => sources(page).locator(`[data-source=${name}]`)
const quarantineForm = (page: Page) => page.getByRole('region', { name: 'Quarantine a source' })
const cell = (page: Page, name: string, n: number) => source(page, name).locator('td').nth(n)

test('AD-EGR-001: the sources table shows address, EHLO name, state, warm-up, allowance and quarantine', async ({
  page,
}) => {
  await openView(page, suite(), 'egress')
  await expect(sources(page).getByRole('columnheader')).toHaveText([
    'Source',
    'Address',
    'EHLO name',
    'State',
    'Warm-up',
    'Today',
    'Quarantine',
    'Actions',
  ])
  // reading the table is what makes outbound take a first allowance of a warm-up source (see the bug test)
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(cell(page, 'ip2', 2)).toHaveText('Sending', { timeout: 1000 })
    await expect(cell(page, 'ip3', 2)).toHaveText('Sending', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(page.getByText('The addresses outbound mail leaves from', { exact: false })).toBeVisible()
  // [address, EHLO, state, warm-up, today, quarantine]
  const row = (name: string) => [0, 1, 2, 3, 4, 5].map((n) => cell(page, name, n))
  const expected: Record<string, (string | RegExp)[]> = {
    ip1: ['system', '—', 'Sending', '—', 'No cap; 0 sent', '—'],
    ip2: [
      'system',
      '—',
      'Sending',
      /^Day \d+ of 3650: 10,000\/h, 100,000\/day$/,
      /^[\d,]+ left of 100,000 today; \d+ sent$/,
      '—',
    ],
    ip3: ['127.0.0.1', 'mx3.audit.test', 'Sending', 'Day 1 of 30: 1/day', /^[01] left of 1 today; [01] sent$/, '—'],
    ip4: ['system', '—', 'Disabled', '—', 'No cap; 0 sent', '—'],
  }
  for (const [name, texts] of Object.entries(expected))
    for (const [n, locator] of row(name).entries())
      await expect(locator, `${name} column ${n}`).toHaveText(texts[n] as string | RegExp)
  // the warm-up cap of ip3 is used up by one message through its pool
  await enqueue(suite().url, { from: 'warm@audit.example', pool: 'warm', rcpts: [`a@${unique('w')}.defer.test`] })
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(cell(page, 'ip3', 2)).toHaveText('Warm-up cap reached', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(cell(page, 'ip3', 4)).toHaveText('0 left of 1 today; 1 sent')
  await expect.poll(() => smarthost().accepted.length).toBeGreaterThan(0)
})

test('AD-EGR-003: the pools table lists each pool with its members and weights', async ({ page }) => {
  await openView(page, suite(), 'egress')
  const pools = page.getByRole('table', { name: 'Pools' })
  await expect(pools.getByRole('columnheader')).toHaveText(['Pool', 'Members (weight)'])
  await expect(pools.locator('tbody tr').filter({ hasText: 'bulk' })).toContainText('ip1 ×1, ip2 ×3')
  await expect(pools.locator('tbody tr').filter({ hasText: 'warm' })).toContainText('ip3 ×1')
})

test('AD-EGR-004: quarantine asks first, shows the reason and end, marks the pool and leaves the form', async ({
  page,
}) => {
  await openView(page, suite(), 'egress')
  const form = quarantineForm(page)
  await expect(form.getByLabel('For').locator('option')).toHaveText([
    '15 minutes',
    '1 hour',
    '1 day',
    '7 days',
    '30 days',
  ])
  await expect(form.getByLabel('For')).toHaveValue('1d')
  await expect(form.getByLabel('Source').locator('option')).toHaveText(['ip1', 'ip2', 'ip3', 'ip4'])
  await form.getByLabel('Source').selectOption('ip2')
  await form.getByLabel('Reason').fill('Listed on SBL')
  await form.getByLabel('For').selectOption('15m')
  await form.getByRole('button', { name: 'Quarantine' }).click()
  await expect(form).toContainText('Stop sending from ip2? Its pools send from their other members.')
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(cell(page, 'ip2', 2)).toHaveText('Sending')
  await form.getByRole('button', { name: 'Quarantine' }).click()
  await form.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Quarantined ip2' })).toBeVisible()
  await expect(cell(page, 'ip2', 2)).toHaveText('Quarantined')
  await expect(cell(page, 'ip2', 5)).toHaveText(/^Listed on SBL \(until .* UTC\)$/)
  await expect(page.getByRole('table', { name: 'Pools' })).toContainText('ip2 ×3 (quarantined)')
  await expect(form.getByLabel('Source').locator('option')).toHaveText(['ip1', 'ip3', 'ip4'])
  // a quarantine without a reason
  await form.getByLabel('Source').selectOption('ip1')
  await form.getByLabel('Reason').fill('')
  await form.getByRole('button', { name: 'Quarantine' }).click()
  await form.getByRole('button', { name: 'Confirm' }).click()
  await expect(cell(page, 'ip1', 5)).toHaveText(/^no reason given \(until .* UTC\)$/)
})

test('AD-EGR-005: Restore asks first, says how many quarantines ended and lifts one made on the Shaping page', async ({
  page,
}) => {
  await openView(page, suite(), 'shaping')
  const add = page.getByRole('region', { name: 'Add an override' })
  await add.getByLabel('Override').selectOption('suspend_source')
  await add.getByRole('combobox', { name: /^Source/ }).selectOption('ip3')
  await add.getByLabel('Reason').fill('held from Shaping')
  await add.getByRole('button', { name: 'Add override' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Quarantine source: ip3 → every site' })).toBeVisible()
  await page.goto(`${suite().url}/admin/#/egress`)
  await expect(cell(page, 'ip3', 2)).toHaveText('Quarantined')
  await expect(cell(page, 'ip3', 5)).toHaveText(/^held from Shaping \(until .* UTC\)$/)
  const restore = source(page, 'ip3').getByRole('button', { name: 'Restore' })
  await restore.click()
  await expect(source(page, 'ip3')).toContainText('Send from ip3 again?')
  await source(page, 'ip3').getByRole('button', { name: 'Cancel' }).click()
  await expect(cell(page, 'ip3', 2)).toHaveText('Quarantined')
  await restore.click()
  await source(page, 'ip3').getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Restored ip3 (1 quarantine ended)' })).toBeVisible()
  await expect(cell(page, 'ip3', 2)).not.toHaveText('Quarantined')
  await expect(source(page, 'ip3').getByRole('button', { name: 'Restore' })).toHaveCount(0)
})

off.test('AD-EGR-002: with shaping off Egress IPs and Shaping say so', async ({ page, errors }) => {
  errors.allow(/.*/)
  await openView(page, off.suite(), 'egress')
  await expect(page.getByText('Traffic shaping is off.')).toBeVisible()
  await expect(
    page.getByText('Set [shaping] enabled = true in outbound.ini to use egress pools and shaping.'),
  ).toBeVisible()
  await page.goto(`${off.suite().url}/admin/#/shaping`)
  await expect(page.getByRole('heading', { level: 1, name: 'Shaping' })).toBeVisible()
  await expect(page.getByText('Traffic shaping is off.')).toBeVisible()
})
