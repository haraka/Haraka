import { expect, type Locator, type Page } from '@playwright/test'
import { enqueue, messagesOf, newAccount, openView, operatorApiAt, serverTest, submit, unique } from './support/ops.ts'

const { test, suite } = serverTest({})

const groups = (page: Page) => page.getByRole('table', { name: 'Queue groups' })
const filterForm = (page: Page) => page.getByRole('search', { name: 'Bulk queue filter' })
const confirmCard = (page: Page) => page.getByRole('region', { name: 'Confirm' })

async function show(
  page: Page,
  f: { by?: string; tenant?: string; campaign?: string; pool?: string; domain?: string; category?: string },
) {
  const form = filterForm(page)
  await form.getByLabel('Group by').selectOption(f.by ?? 'campaign')
  await form.getByLabel('Tenant', { exact: true }).fill(f.tenant ?? '')
  await form.getByLabel('Campaign', { exact: true }).fill(f.campaign ?? '')
  await form.getByLabel('Pool', { exact: true }).fill(f.pool ?? '')
  await form.getByLabel('Domain', { exact: true }).fill(f.domain ?? '')
  await form.getByLabel('Failing with').selectOption(f.category ?? '')
  await form.getByRole('button', { name: 'Show' }).click()
}

const cells = (row: Locator) => row.locator('td').allTextContents()

test('AD-BULK-001: the summary groups the queue by campaign, domain, tenant, site or pool, and every filter narrows it', async ({
  page,
}) => {
  const tenant = unique('ten')
  const [d1, d2] = [`${unique('a')}.defer.test`, `${unique('b')}.defer.test`]
  const [promo, news] = [unique('promo'), unique('news')]
  await enqueue(suite().url, { tenant, campaign: promo, pool: 'bulk', rcpts: [`a@${d1}`, `b@${d2}`] })
  await enqueue(suite().url, { tenant, campaign: promo, rcpts: [`c@${d1}`] })
  await enqueue(suite().url, { tenant, campaign: news, rcpts: [`d@${d2}`], quarantine: 'held' })
  await openView(page, suite(), 'bulk')
  await expect(filterForm(page).getByLabel('Group by')).toHaveValue('campaign')
  await expect(filterForm(page).getByLabel('Group by').locator('option')).toHaveText([
    'MX site',
    'Domain',
    'Tenant',
    'Campaign',
    'Egress pool',
  ])
  await expect(page.locator('p.muted').first()).toBeVisible()

  // campaign (default); the tenant filter keeps this test's groups
  await show(page, { tenant })
  await expect(groups(page).getByRole('columnheader')).toHaveText([
    'Campaign',
    'Ready',
    'Deferred',
    'Being delivered',
    'Quarantined',
    'Oldest',
    'Next attempt',
    'Failing with',
    'Actions',
  ])
  const promoRow = groups(page).locator(`[data-group="${promo}"]`)
  const newsRow = groups(page).locator(`[data-group="${news}"]`)
  await expect(async () => {
    await filterForm(page).getByRole('button', { name: 'Show' }).click()
    // 3 recipients in 3 items (a@d1 and b@d2 are one item with two domains: one item per domain)
    await expect(promoRow.locator('td').nth(1)).toHaveText('3', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  expect(await cells(promoRow)).toEqual([
    '0',
    '3',
    '0',
    '0',
    expect.stringMatching(/ago|now|s$/),
    expect.stringMatching(/^in /),
    'dns 3',
    expect.stringContaining('Suspend'),
  ])
  expect(await cells(newsRow)).toEqual(['0', '0', '0', '1', expect.any(String), '—', '—', expect.any(String)])
  await expect(groups(page).locator('tfoot')).toContainText('4 on this page')

  // by pool: the unpooled items are the null group
  await show(page, { by: 'pool', tenant })
  await expect(groups(page).getByRole('columnheader').first()).toHaveText('Egress pool')
  await expect(groups(page).locator('[data-group=""]')).toContainText('(no egress pool)')
  await expect(groups(page).locator('[data-group=""] button')).toHaveCount(0)
  await expect(groups(page).locator('[data-group="bulk"]')).toBeVisible()
  // by tenant
  await show(page, { by: 'tenant', tenant })
  await expect(groups(page).getByRole('columnheader').first()).toHaveText('Tenant')
  await expect(groups(page).locator(`[data-group="${tenant}"]`)).toBeVisible()
  // by domain, and the domain filter
  await show(page, { by: 'domain', tenant })
  await expect(groups(page).getByRole('columnheader').first()).toHaveText('Domain')
  await expect(groups(page).locator(`[data-group="${d1}"]`)).toBeVisible()
  await expect(groups(page).locator(`[data-group="${d2}"]`)).toBeVisible()
  await show(page, { by: 'domain', tenant, domain: d1.toUpperCase() })
  await expect(groups(page).locator(`[data-group="${d1}"]`)).toBeVisible()
  await expect(groups(page).locator(`[data-group="${d2}"]`)).toHaveCount(0)
  // by MX site: a site names its domains
  await show(page, { by: 'site', tenant })
  await expect(groups(page).getByRole('columnheader').first()).toHaveText('MX site')
  await expect(groups(page).locator(`[data-group="domain:${d1}"]`)).toContainText('(1 domain)')
  // campaign and pool filters
  await show(page, { tenant, campaign: news })
  await expect(groups(page).locator('tbody tr')).toHaveCount(1)
  await show(page, { by: 'campaign', tenant, pool: 'bulk' })
  await expect(groups(page).locator('tbody tr')).toHaveCount(1)
  await expect(groups(page).locator(`[data-group="${promo}"]`)).toBeVisible()
  // failure category
  await show(page, { tenant, category: 'dns' })
  await expect(groups(page).locator(`[data-group="${promo}"]`)).toContainText('dns 3')
  // the category scopes the row actions (retry, move, bounce), not the table: the row stays, its action counts none
  await show(page, { tenant, category: 'rate_limit' })
  await expect(groups(page).locator(`[data-group="${promo}"]`)).toContainText('dns 3')
  await groups(page).locator(`[data-group="${promo}"]`).getByRole('button', { name: 'Retry now' }).click()
  await expect(confirmCard(page)).toContainText(`Retry now up to 0 items of campaign ${promo} failing with rate_limit?`)
  await confirmCard(page).getByRole('button', { name: 'Cancel' }).click()
  await show(page, { tenant: `none-${tenant}` })
  await expect(page.getByText('No queued mail matches.')).toBeVisible()
})

test('AD-BULK-001: more than 100 groups are paged', async ({ page }) => {
  const tenant = unique('many')
  for (let i = 0; i < 101; i += 17)
    await Promise.all(
      Array.from({ length: Math.min(17, 101 - i) }, (_, k) =>
        enqueue(suite().url, {
          tenant,
          campaign: `camp${String(i + k).padStart(3, '0')}`,
          rcpts: [`a@${unique('m')}.defer.test`],
          quarantine: 'paging',
        }),
      ),
    )
  await openView(page, suite(), 'bulk')
  await show(page, { tenant })
  const rows = groups(page).locator('tbody tr')
  await expect(rows).toHaveCount(100)
  await expect(groups(page).locator('tfoot')).toContainText('100 on this page')
  await expect(page.getByRole('button', { name: 'Previous page' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Next page' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toHaveAttribute('data-group', 'camp100')
  await expect(page.getByRole('button', { name: 'Next page' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Previous page' }).click()
  await expect(rows).toHaveCount(100)
  await expect(rows.first()).toHaveAttribute('data-group', 'camp000')
})

test("AD-BULK-002: Suspend holds a campaign's mail, Resume releases it; tenants have no Suspend", async ({ page }) => {
  const [tenant, campaign] = [unique('ten'), unique('sus')]
  const domain = `${unique('s')}.defer.test`
  await enqueue(suite().url, { tenant, campaign, rcpts: [`a@${domain}`, `b@${domain}`] })
  await openView(page, suite(), 'bulk')
  await show(page, { tenant })
  const row = groups(page).locator(`[data-group="${campaign}"]`)
  await expect(async () => {
    await filterForm(page).getByRole('button', { name: 'Show' }).click()
    await expect(row.locator('td').nth(1)).toHaveText('1', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await row.getByRole('button', { name: 'Suspend' }).click()
  await expect(confirmCard(page)).toContainText(`Suspend campaign ${campaign} (1 queued)?`)
  await expect(confirmCard(page).getByLabel('For').locator('option')).toHaveText(['1 hour', '1 day', 'Until resumed'])
  await confirmCard(page).getByLabel('For').selectOption({ label: 'Until resumed' })
  await confirmCard(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Suspend: 1 item of ${campaign}` })).toBeVisible()
  // new mail of the suspended campaign is held: ready, never attempted
  await enqueue(suite().url, { tenant, campaign, rcpts: [`c@${domain}`] })
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(row.locator('td').nth(0)).toHaveText('1')
  await expect(row.locator('td').nth(1)).toHaveText('1')
  await row.getByRole('button', { name: 'Resume' }).click()
  await confirmCard(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Resume: 2 items of ${campaign}` })).toBeVisible()
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(row.locator('td').nth(1)).toHaveText('2', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(row.locator('td').nth(0)).toHaveText('0')

  // a tenant cannot be suspended as a whole
  await show(page, { by: 'tenant', tenant })
  const tenantRow = groups(page).locator(`[data-group="${tenant}"]`)
  await expect(tenantRow.getByRole('button')).toHaveText(['Retry now', 'Move', 'Bounce'])
})

const attemptsOf = async (campaign: string): Promise<number[]> => {
  const { api } = await operatorApiAt(suite().url)
  const { items } = await api.get<{ items: { attempts: number; destination: { campaign?: string } }[] }>(
    '/queue?limit=200',
  )
  return items.filter((i) => i.destination.campaign === campaign).map((i) => i.attempts)
}

test("AD-BULK-003: Retry now makes the campaign's deferred items try again", async ({ page }) => {
  const [tenant, campaign] = [unique('ten'), unique('retry')]
  const domain = `${unique('r')}.defer.test`
  await enqueue(suite().url, { tenant, campaign, rcpts: [`a@${domain}`] })
  await enqueue(suite().url, { tenant, campaign, rcpts: [`b@${unique('r')}.defer.test`] })
  await openView(page, suite(), 'bulk')
  await show(page, { tenant })
  const row = groups(page).locator(`[data-group="${campaign}"]`)
  await expect(async () => {
    await filterForm(page).getByRole('button', { name: 'Show' }).click()
    await expect(row.locator('td').nth(1)).toHaveText('2', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  expect(await attemptsOf(campaign)).toEqual([1, 1])
  await row.getByRole('button', { name: 'Retry now' }).click()
  await expect(confirmCard(page)).toContainText(`Retry now 2 items of campaign ${campaign}?`)
  await confirmCard(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Retry now: 2 items of ${campaign}` })).toBeVisible()
  await expect.poll(() => attemptsOf(campaign)).toEqual([2, 2])
})

test('AD-BULK-004: Move binds the items to the chosen pool', async ({ page }) => {
  const [tenant, campaign] = [unique('ten'), unique('mv')]
  await enqueue(suite().url, { tenant, campaign, rcpts: [`a@${unique('m')}.defer.test`] })
  await openView(page, suite(), 'bulk')
  await show(page, { tenant })
  const row = groups(page).locator(`[data-group="${campaign}"]`)
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Move' }).click()
  // the question never names the pool chosen below
  await expect(confirmCard(page)).toContainText(`Move 1 item of campaign ${campaign} to another pool?`)
  await expect(confirmCard(page).getByLabel('To pool').locator('option')).toHaveText([
    'bulk',
    'default',
    'Default pool selection',
  ])
  await confirmCard(page).getByLabel('To pool').selectOption('bulk')
  await confirmCard(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Move: 1 item of ${campaign}` })).toBeVisible()
  await show(page, { by: 'pool', tenant })
  await expect(groups(page).locator('[data-group="bulk"]')).toContainText('1')
  await expect(groups(page).locator('[data-group=""]')).toHaveCount(0)
})

test('AD-BULK-005: Bounce needs a reason, removes the items and sends the sender a bounce message with it', async ({
  page,
}) => {
  const sender = await newAccount(suite().url, 'bn')
  const [d1, d2] = [`${unique('x')}.defer.test`, `${unique('y')}.defer.test`]
  // submitted mail carries its sender's login: only such mail gets a bounce message (no bounce to a forged sender)
  await submit(suite(), sender, [`a@${d1}`, `b@${d1}`])
  await submit(suite(), sender, [`c@${d2}`])
  await openView(page, suite(), 'bulk')
  await show(page, { by: 'domain', domain: d1 })
  const row = groups(page).locator(`[data-group="${d1}"]`)
  await expect(async () => {
    await filterForm(page).getByRole('button', { name: 'Show' }).click()
    await expect(row.locator('td').nth(1)).toHaveText('1', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await row.getByRole('button', { name: 'Bounce' }).click()
  await expect(confirmCard(page)).toContainText(`Bounce 1 item of domain ${d1}?`)
  const reason = confirmCard(page).getByLabel('Reason (in the bounce message)')
  await expect(reason).toHaveAttribute('maxlength', '512')
  await confirmCard(page).getByRole('button', { name: 'Confirm' }).click()
  // the reason is required: the form does not go
  await expect(confirmCard(page)).toBeVisible()
  await reason.fill('Campaign cancelled by the operator')
  await confirmCard(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Bounce: 1 item of ${d1}` })).toBeVisible()
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(page.getByText('No queued mail matches.')).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect.poll(async () => (await messagesOf(suite(), sender.name)).length).toBe(1)
  const [dsn] = await messagesOf(suite(), sender.name)
  expect(dsn).toMatch(/Content-Type: multipart\/report/i)
  expect(dsn).toContain('Campaign cancelled by the operator')
  expect(dsn).toContain(`a@${d1}`)
  expect(dsn).toContain(`b@${d1}`)
  expect(dsn).toMatch(/Action: failed/i)
  // the other domain's mail is still queued
  await show(page, { by: 'domain', domain: d2 })
  await expect(groups(page).locator(`[data-group="${d2}"]`)).toBeVisible()
})

test('AD-BULK-006: Refresh reads the summary again', async ({ page }) => {
  const [tenant, campaign] = [unique('ten'), unique('rf')]
  await openView(page, suite(), 'bulk')
  await show(page, { tenant })
  await expect(page.getByText('No queued mail matches.')).toBeVisible()
  await enqueue(suite().url, { tenant, campaign, rcpts: [`a@${unique('f')}.defer.test`], quarantine: 'x' })
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(groups(page).locator(`[data-group="${campaign}"]`)).toBeVisible()
})
