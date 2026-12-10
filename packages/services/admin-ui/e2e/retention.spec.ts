import { expect, test } from '@playwright/test'
import { newUser, OPERATOR, signIn } from './support.ts'

test('policies, a dry run, a legal hold and an export from the Retention page', async ({ page }) => {
  const user = await newUser('held')
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.getByRole('link', { name: 'Retention' }).click()

  const policies = page.getByRole('region', { name: 'Policies' })
  await policies.getByRole('combobox', { name: 'Mailbox', exact: true }).selectOption('name')
  await expect(policies.getByLabel('Mailbox name')).toBeVisible()
  await policies.getByRole('combobox', { name: 'Mailbox', exact: true }).selectOption('Junk')
  await policies.getByLabel('Delete messages older than (days)').fill('14')
  await policies.getByLabel('Archive each message before deleting it').check()
  await policies.getByRole('button', { name: 'Add policy' }).click()
  const row = policies.getByRole('row').filter({ hasText: 'Junk (special use)' })
  await expect(row).toContainText('14 days')
  await expect(row).toContainText('Yes')

  const runs = page.getByRole('region', { name: 'Runs' })
  await runs.getByRole('button', { name: 'Dry run' }).click()
  await expect(runs).toContainText('Dry run')
  await expect(runs).toContainText('Would delete 0 messages')

  const holds = page.getByRole('region', { name: 'Legal holds' })
  await holds.getByLabel('Account (login or address)').fill(user.name)
  await holds.getByLabel('Reason').fill('e2e case')
  await holds.getByRole('button', { name: 'Place hold' }).click()
  const hold = holds.getByRole('row').filter({ hasText: user.name })
  await expect(hold).toContainText('Active')
  await hold.getByRole('button', { name: 'Release' }).click()
  await hold.getByRole('button', { name: 'Confirm' }).click()
  await expect(hold).toContainText(`by ${OPERATOR.username}`)
  await expect(hold.getByRole('button', { name: 'Release' })).toHaveCount(0)

  const exports = page.getByRole('region', { name: 'Exports' })
  await exports.getByLabel('Account (login or address)').fill(user.name)
  await exports.getByRole('button', { name: 'Export' }).click()
  await expect(exports.getByRole('table', { name: 'Mailbox exports' })).toContainText(user.name)

  await page.reload()
  await expect(page.getByRole('table', { name: 'Audit trail' })).toContainText('hold-release')
})
