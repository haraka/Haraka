import { expect, OPERATOR, signIn, test } from './fixtures.ts'
import { card } from './support/blocklist.ts'

const many = Array.from({ length: 34 }, (_, i) => `203.0.114.${i + 10}`)
test.use({ auditOptions: { ipv4: [...many, '198.18.0.0/15', 'not-an-address', '10.0.0.1'], label: 'many' } })

test('AD-BLK-003: skipped ranges and non-addresses are named, and the addresses past the limit are counted', async ({
  page,
}) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/domains')
  await expect(card(page)).toContainText('198.18.0.0/15 (a range: only single addresses are checked)')
  await expect(card(page)).toContainText('not-an-address (not an address)')
  await expect(card(page)).toContainText('10.0.0.1 (not a public address)')
  await expect(card(page)).toContainText('2 more configured addresses are not checked: at most 32 are.')
})
