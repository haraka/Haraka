import { expect, OPERATOR, signIn, test, unique } from './fixtures.ts'

test.use({ auditOptions: { retireAfter: '4s', label: 'retire' }, seedTenants: false })

test('AD-DOM-022: a retired key cannot be deleted while it is kept, and can once [dkim] retire_after has passed', async ({
  page,
  operator,
}) => {
  const domain = `${unique('ret')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  const old = await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const next = await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  const keys = page.getByRole('table', { name: 'DKIM keys' })
  const row = keys.locator(`tr[data-selector="${old.selector}"]`)
  await keys.locator(`tr[data-selector="${next.selector}"]`).getByRole('button', { name: 'Activate' }).click()
  await page.getByRole('button', { name: `Activate ${next.selector} anyway` }).click()
  await expect(row).toHaveAttribute('data-state', 'retired')
  await expect(row).toContainText('kept until')
  await expect(row.getByRole('button', { name: 'Delete' })).toHaveCount(0)
  expect((await operator.raw('DELETE', `/onboard/domains/${domain}/dkim/${old.selector}`)).status).toBe(409)

  // the record stays published for retire_after; then the key may go
  await expect(async () => {
    await page.reload()
    await expect(row.getByRole('button', { name: 'Delete' })).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(row).not.toContainText('kept until')
  await row.getByRole('button', { name: 'Delete' }).click()
  await expect(row).toContainText(`Delete key ${old.selector}?`)
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Deleted DKIM key ${old.selector}` })).toBeVisible()
  await expect(row).toHaveCount(0)
  await expect(keys.locator(`tr[data-selector="${next.selector}"]`)).toHaveAttribute('data-state', 'active')
})
