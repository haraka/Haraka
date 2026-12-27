import { expect } from '@playwright/test'
import { openView, shapedServer } from './support/ops.ts'

const { test, suite } = shapedServer()

// BUG a4-ops-01: the first read of the table asks outbound for a warm-up source's first allowance, which is not there
// yet: the source reads "Warm-up cap reached" next to "100,000 left of 100,000 today" until the next read.
test('AD-EGR-001: a source that has not sent yet reads Sending on the first view', async ({ page }) => {
  test.fail(
    true,
    'BUG a4-ops-01: a warm-up source with its whole allowance left reads "Warm-up cap reached" on the first view',
  )
  await openView(page, suite(), 'egress')
  const ip2 = page.getByRole('table', { name: 'Egress sources' }).locator('[data-source=ip2]')
  await expect(ip2.locator('td').nth(4)).toContainText('100,000 left of 100,000 today')
  await expect(ip2.locator('td').nth(2)).toHaveText('Sending', { timeout: 2000 })
})

// BUG a4-ops-02: "sent" counts the allowance a worker took for itself (a batch of 100), not messages sent.
test('AD-EGR-001: Today counts the messages sent, not the allowance taken', async ({ page }) => {
  test.fail(true, 'BUG a4-ops-02: a warm-up source that sent nothing reads "100 sent"')
  await openView(page, suite(), 'egress')
  const ip2 = page.getByRole('table', { name: 'Egress sources' }).locator('[data-source=ip2]')
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(ip2.locator('td').nth(2)).toHaveText('Sending', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(ip2.locator('td').nth(4)).toHaveText(/; 0 sent$/, { timeout: 2000 })
})
