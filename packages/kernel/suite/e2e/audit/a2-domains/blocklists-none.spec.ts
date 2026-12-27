import { expect, OPERATOR, signIn, test } from './fixtures.ts'
import { banner, card } from './support/blocklist.ts'

test.use({ auditOptions: { ipv4: ['192.0.2.10', '10.0.0.1'], label: 'none' } })

test('AD-BLK-002: the card says what to set, offers no table, Check now is disabled and there is no banner', async ({
  page,
}) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/domains')
  await expect(card(page).locator('[data-blocklists=none]')).toContainText('haraka quickstart --ip')
  await expect(card(page).getByRole('button', { name: 'Check now' })).toBeDisabled()
  await expect(card(page).getByRole('table')).toHaveCount(0)
  await expect(card(page)).toContainText('192.0.2.10 (not a public address)')
  await expect(banner(page)).toHaveCount(0)
})
