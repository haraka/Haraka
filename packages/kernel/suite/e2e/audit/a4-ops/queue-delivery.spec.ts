import { expect, type Page } from '@playwright/test'
import { newAccount, openView, operatorApiAt, serverTest, startStallServer, submit, unique } from './support/ops.ts'

let stall: Awaited<ReturnType<typeof startStallServer>>
const { test, suite } = serverTest(
  async () => {
    stall = await startStallServer()
    return { config: { outbound: { relay: { host: '127.0.0.1', port: stall.port } } } }
  },
  () => stall.close(),
)

const table = (page: Page) => page.getByRole('table', { name: 'Queue items' })

/** Mail under delivery to the smarthost that never answers; its queue row once the queue shows it. */
async function underDelivery(page: Page, prefix: string) {
  const sender = await newAccount(suite().url, prefix)
  const domain = `${unique('u')}.example`
  await submit(suite(), sender, [`one@${domain}`])
  await openView(page, suite(), 'queue')
  const filter = page.getByRole('search', { name: 'Queue filter' })
  await filter.getByLabel('Sender').fill(sender.name)
  await filter.getByLabel('State').selectOption('leased')
  await expect(async () => {
    await filter.getByRole('button', { name: 'Filter' }).click()
    await expect(table(page).locator('tbody tr')).toHaveCount(1, { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  return { sender, domain, row: table(page).locator('tbody tr') }
}

test('AD-Q-009: an item under delivery is found by State "Being delivered" and its badge says so', async ({ page }) => {
  const { row, domain } = await underDelivery(page, 'q9')
  await expect(row.locator('td').nth(1)).toHaveText(`remote → ${domain}`)
  await expect(row.locator('td').nth(2)).toHaveText('being delivered')
  await expect(row.locator('td').nth(3)).toHaveText('0')
})

test('AD-Q-005: deleting an item under delivery says the removal is pending', async ({ page }) => {
  const { row } = await underDelivery(page, 'q5p')
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: 'Removal pending: the item goes when its current delivery attempt ends' }),
  ).toBeVisible()
})

test('AD-BULK-001: the Being delivered column counts the items under delivery', async ({ page }) => {
  const { domain } = await underDelivery(page, 'b1')
  await page.goto(`${suite().url}/admin/#/bulk`)
  const form = page.getByRole('search', { name: 'Bulk queue filter' })
  await form.getByLabel('Group by').selectOption('domain')
  await form.getByLabel('Domain', { exact: true }).fill(domain)
  await form.getByRole('button', { name: 'Show' }).click()
  const row = page.getByRole('table', { name: 'Queue groups' }).locator(`[data-group="${domain}"]`)
  await expect(row.locator('td').nth(0)).toHaveText('0')
  await expect(row.locator('td').nth(2)).toHaveText('1')
})

test('AD-EGR-006: Busy sites lists the site of a connection that is open, with its domains', async ({ page }) => {
  await underDelivery(page, 'e6')
  await page.goto(`${suite().url}/admin/#/egress`)
  const sites = page.getByRole('table', { name: 'Busy sites' })
  await expect(sites.getByRole('columnheader')).toHaveText(['Site', 'Connections', 'Domains'])
  const row = sites.locator('tbody tr').filter({ hasText: `relay:127.0.0.1:${stall.port}` })
  await expect(row.locator('th')).toHaveText(`relay:127.0.0.1:${stall.port}`)
  // one connection for each item under delivery on this server (earlier tests left theirs open)
  const { api } = await operatorApiAt(suite().url)
  const leased = (await api.get<{ items: unknown[] }>('/queue?state=leased&limit=200')).items.length
  expect(leased).toBeGreaterThanOrEqual(1)
  await expect(row.locator('td').nth(0)).toHaveText(String(leased))
  // a smarthost is one site of its own; the domains behind it are listed for MX sites only
  await expect(row.locator('td').nth(1)).toHaveText('—')
})
