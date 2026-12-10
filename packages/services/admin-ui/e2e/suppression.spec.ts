import { expect, test } from '@playwright/test'
import { OPERATOR, signIn, unique, watchErrors } from './support.ts'

test('suppress, filter, import and remove on the Suppression page', async ({ page }) => {
  const errors = watchErrors(page)
  const tenant = unique('t')
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.getByRole('link', { name: 'Suppression' }).click()
  const filter = page.getByRole('search', { name: 'Suppression filter' })
  await filter.getByLabel('Tenant').fill(tenant)
  await filter.getByRole('button', { name: 'Show' }).click()
  await expect(page.getByText('Nothing is suppressed.')).toBeVisible()

  const add = page.getByRole('region', { name: 'Suppress an address' })
  await add.getByLabel('Address or domain').fill('nobody')
  await add.getByRole('button', { name: 'Suppress' }).click()
  await expect(add.getByRole('alert')).toContainText('Enter an address')
  await add.getByLabel('Address or domain').fill('Complainer@Example.net')
  await add.getByRole('combobox', { name: 'Reason' }).selectOption('complaint')
  await add.getByRole('button', { name: 'Suppress' }).click()
  const table = page.getByRole('table', { name: 'Suppressed addresses' })
  await expect(table).toContainText('complainer@example.net')
  await expect(table).toContainText('Complaint')

  const upload = page.getByRole('region', { name: 'Import CSV' })
  await upload.getByLabel('CSV file').setInputFiles({
    name: 'list.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('target,reason\nbounced@example.net,bounce\nblocked.example\n'),
  })
  await upload.getByRole('button', { name: 'Import' }).click()
  await expect(page.getByRole('status').filter({ hasText: '2 entries added' })).toBeVisible()
  await expect(table.getByRole('row')).toHaveCount(4)

  await filter.getByRole('combobox', { name: 'Reason' }).selectOption('bounce')
  await filter.getByRole('button', { name: 'Show' }).click()
  await expect(table.getByRole('row')).toHaveCount(2)
  await expect(table).toContainText('bounced@example.net')

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  expect((await download).suggestedFilename()).toBe(`suppression-${tenant}.csv`)

  const row = table.getByRole('row').filter({ hasText: 'bounced@example.net' })
  await row.getByRole('button', { name: 'Remove' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('Nothing is suppressed.')).toBeVisible()
  expect(errors).toEqual([])
})
