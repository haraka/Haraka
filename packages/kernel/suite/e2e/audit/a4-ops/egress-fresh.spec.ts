import { expect } from '@playwright/test'
import { openView, shapedServer } from './support/ops.ts'

const { test, suite } = shapedServer()

test('AD-EGR-001: a source that has not sent yet reads Sending on the first view', async ({ page }) => {
  await openView(page, suite(), 'egress')
  const ip2 = page.getByRole('table', { name: 'Egress sources' }).locator('[data-source=ip2]')
  await expect(ip2.locator('td').nth(4)).toContainText('100,000 left of 100,000 today')
  await expect(ip2.locator('td').nth(2)).toHaveText('Sending', { timeout: 2000 })
})

test('AD-EGR-001: Today counts the messages sent, not the allowance taken', async ({ page }) => {
  await openView(page, suite(), 'egress')
  const ip2 = page.getByRole('table', { name: 'Egress sources' }).locator('[data-source=ip2]')
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(ip2.locator('td').nth(2)).toHaveText('Sending', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(ip2.locator('td').nth(4)).toHaveText(/; 0 sent$/, { timeout: 2000 })
})
