import { expect } from '@playwright/test'
import { openView, serverTest } from './support/ops.ts'

const { test, suite } = serverTest({})

test('P-17: a request that gets no answer reads as a sentence', async ({ page, errors }) => {
  errors.allow(/requestfailed: .*\/api\/v1\/queue/)
  errors.allow(/console: Failed to load resource: net::ERR_FAILED/)
  await openView(page, suite(), 'queue')
  await expect(page.getByRole('search', { name: 'Queue filter' })).toBeVisible()
  await page.route('**/api/v1/queue?*', (route) => route.abort('failed'))
  await page.getByRole('search', { name: 'Queue filter' }).getByRole('button', { name: 'Filter' }).click()
  await expect(page.getByRole('alert')).toHaveText('Cannot reach the server. Check your connection and try again.')
})
