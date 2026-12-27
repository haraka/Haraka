import { expect, OPERATOR, signIn, test } from './fixtures.ts'
import { card, options } from './support/blocklist.ts'

test.use({ auditOptions: { ...options, dnsbl: false, label: 'off' } })

test('AD-BLK-001: with [dnsbl] enabled = false the card says so and Check now is disabled', async ({
  page,
  operator,
}) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/domains')
  await expect(card(page)).toContainText('Checks are off: onboard.ini [dnsbl] enabled = false')
  await expect(card(page).getByRole('button', { name: 'Check now' })).toBeDisabled()
  expect((await operator.raw('POST', '/onboard/blocklists/check')).status).toBe(409)
})
