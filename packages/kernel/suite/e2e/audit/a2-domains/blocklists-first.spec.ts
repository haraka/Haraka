import { expect, OPERATOR, signIn, test } from './fixtures.ts'
import { ADDRESS, ZEN, banner, card, listings, options, row } from './support/blocklist.ts'

test.use({ auditOptions: { ...options, label: 'first' } })

test('AD-BLK-001: the card: what is checked, "Not checked yet", Check now fills the table and the time', async ({
  page,
  suite,
}) => {
  await listings(suite)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/domains')
  await expect(card(page)).toContainText('[main] ipv4')
  await expect(card(page)).toContainText('checked against DNS blocklists once a day')
  await expect(card(page)).toContainText('Not checked yet')
  await expect(card(page).getByRole('table', { name: 'Blocklist listings' })).toHaveCount(0)
  await expect(banner(page)).toHaveCount(0)
  await expect(card(page).getByRole('button', { name: 'Check now' })).toBeEnabled()
  await card(page).getByRole('button', { name: 'Check now' }).click()
  await expect(card(page)).toContainText(/Last checked \d{4}-\d\d-\d\d \d\d:\d\d UTC/)
  await expect(card(page)).not.toContainText('Not checked yet')
  await expect(page.getByRole('status').filter({ hasText: 'Checked the sending addresses' })).toBeVisible()
  await expect(row(page, ADDRESS, ZEN)).toHaveAttribute('data-status', 'listed')
  await expect(banner(page)).toBeVisible()
})
