import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { enqueue, openView, serverTest, unique } from './support/ops.ts'

const { test, suite } = serverTest({})

const confirmCard = (page: Page) => page.getByRole('region', { name: 'Confirm' })

test('P-09: the Move confirmation names the pool chosen in it', async ({ page }) => {
  const [tenant, campaign] = [unique('ten'), unique('mv')]
  await enqueue(suite().url, { tenant, campaign, rcpts: [`a@${unique('m')}.defer.test`] })
  await openView(page, suite(), 'bulk')
  const form = page.getByRole('search', { name: 'Bulk queue filter' })
  await form.getByLabel('Tenant', { exact: true }).fill(tenant)
  await form.getByRole('button', { name: 'Show' }).click()
  await page
    .getByRole('table', { name: 'Queue groups' })
    .locator(`[data-group="${campaign}"]`)
    .getByRole('button', { name: 'Move' })
    .click()
  const to = confirmCard(page).getByLabel('To pool')
  const question = confirmCard(page).locator('.confirm-prompt')
  const items = `1 item of campaign ${campaign}`
  await expect(question).toHaveText(`Move ${items} to pool bulk?`)
  await to.selectOption('default')
  await expect(question).toHaveText(`Move ${items} to pool default?`)
  await to.selectOption('')
  await expect(question).toHaveText(`Move ${items} to the default pool selection?`)
})
