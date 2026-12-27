import { expect } from '@playwright/test'
import { enqueue, openView, serverTest, unique } from './support/ops.ts'

const { test, suite } = serverTest({})

test('AD-BULK-001: grouping by MX site stops at 10 000 domains and says so', async ({ page }) => {
  test.setTimeout(240_000)
  const tag = unique('t')
  const rcpts = Array.from({ length: 10_001 }, (_, i) => `a@d${i}.${tag}.defer.test`)
  await enqueue(suite().url, { tenant: tag, campaign: 'wide', rcpts, quarantine: 'held' })
  await openView(page, suite(), 'bulk')
  const form = page.getByRole('search', { name: 'Bulk queue filter' })
  await form.getByLabel('Group by').selectOption('site')
  await form.getByLabel('Tenant', { exact: true }).fill(tag)
  await form.getByRole('button', { name: 'Show' }).click()
  await expect(
    page.getByText(/Sites of the busiest 10.000 domains only: narrow the filter to see the rest\./),
  ).toBeVisible({ timeout: 120_000 })
})
