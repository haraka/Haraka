import { expect, test } from '@playwright/test'
import { assertWcagContrast, OPERATOR, signIn, unique, url, watchErrors } from './support.ts'

/** Queues mail of a tenant's campaign (what bulk injection queues) through the test hooks. */
async function enqueue(spec: { rcpts: string[]; tenant: string; campaign: string; pool?: string }): Promise<void> {
  const res = await fetch(`${url()}/__test/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(spec),
  })
  expect(res.ok).toBe(true)
}

test('bulk queue: a campaign by group, suspended, resumed, moved and bounced with confirmation', async ({ page }) => {
  const errors = watchErrors(page)
  const campaign = unique('promo')
  const domain = `${unique('b')}.defer.test`
  await enqueue({ rcpts: [`a@${domain}`, `b@${domain}`], tenant: 'acme', campaign, pool: 'bulk' })
  await enqueue({ rcpts: [`c@${domain}`], tenant: 'acme', campaign })

  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.getByRole('link', { name: 'Bulk queue', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Bulk queue' })).toBeVisible()
  const filter = page.getByRole('search', { name: 'Bulk queue filter' })
  await filter.getByLabel('Campaign', { exact: true }).fill(campaign)
  const table = page.getByRole('table', { name: 'Queue groups' })
  const row = table.locator(`[data-group="${campaign}"]`)
  // outbound tries each item once (the test zone fails DNS for *.defer.test) and defers it
  await expect(async () => {
    await filter.getByRole('button', { name: 'Show' }).click()
    await expect(row.locator('td').nth(1)).toHaveText('2', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(row).toContainText('dns 3')
  await assertWcagContrast(page, 'bulk queue')

  const confirm = page.getByRole('region', { name: 'Confirm' })
  await row.getByRole('button', { name: 'Suspend' }).click()
  await expect(confirm).toContainText(`Suspend campaign ${campaign} (2 queued)?`)
  await confirm.getByLabel('For').selectOption({ label: 'Until resumed' })
  await confirm.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Suspend: 2 items of ${campaign}` })).toBeVisible()
  await row.getByRole('button', { name: 'Resume' }).click()
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirm).toHaveCount(0)
  await row.getByRole('button', { name: 'Resume' }).click()
  await confirm.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Resume: 2 items of ${campaign}` })).toBeVisible()

  await filter.getByLabel('Failing with').selectOption('dns')
  await filter.getByRole('button', { name: 'Show' }).click()
  await expect(row.getByRole('button', { name: 'Suspend' })).toHaveCount(0)
  await row.getByRole('button', { name: 'Retry now' }).click()
  await expect(confirm).toContainText(`Retry now up to 2 items of campaign ${campaign} failing with dns?`)
  await confirm.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Retry now: 2 items of ${campaign}` })).toBeVisible()
  await filter.getByLabel('Failing with').selectOption('')

  await filter.getByLabel('Group by').selectOption('pool')
  await filter.getByRole('button', { name: 'Show' }).click()
  const bulk = table.locator('[data-group="bulk"]')
  await expect(table.locator('[data-group=""]')).toContainText('(no egress pool)')
  await bulk.getByRole('button', { name: 'Move' }).click()
  await expect(confirm).toContainText('Move 1 item of egress pool bulk to another pool?')
  await confirm.getByLabel('To pool').selectOption('default')
  await confirm.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Move: 1 item of bulk' })).toBeVisible()
  await expect(table.locator('[data-group="default"]')).toBeVisible()

  await filter.getByLabel('Group by').selectOption('site')
  await filter.getByRole('button', { name: 'Show' }).click()
  const site = table.locator(`[data-group="domain:${domain}"]`)
  await expect(site).toContainText('(1 domains)')
  await site.getByRole('button', { name: 'Bounce' }).click()
  await expect(confirm).toContainText(`Bounce 2 items of MX site domain:${domain}?`)
  await confirm.getByLabel('Reason (in the bounce message)').fill('Campaign cancelled')
  await confirm.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Bounce: 2 items' })).toBeVisible()
  await expect(async () => {
    await filter.getByRole('button', { name: 'Show' }).click()
    await expect(page.getByText('No queued mail matches.')).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  expect(errors).toEqual([])
})
