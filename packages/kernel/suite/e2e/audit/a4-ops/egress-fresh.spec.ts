import { expect } from '@playwright/test'
import { openView, shapedServer } from './support/ops.ts'

const { test, suite } = shapedServer()

// BUG a4-ops-01: the first read of the table asks outbound for a warm-up source's first allowance, which is not there
// yet: the source reads "Warm-up cap reached" next to "100,000 left of 100,000 today" until the next read.
test('AD-EGR-001: a source that has not sent yet reads Sending on the first view', async ({ page }) => {
  test.fail(true, 'BUG a4-ops-01: a warm-up source with its whole allowance left reads "Warm-up cap reached" on the first view')
  await openView(page, suite(), 'egress')
  const ip2 = page.getByRole('table', { name: 'Egress sources' }).locator('[data-source=ip2]')
  await expect(ip2.locator('td').nth(4)).toContainText('100,000 left of 100,000 today')
  await expect(ip2.locator('td').nth(2)).toHaveText('Sending', { timeout: 2000 })
})
