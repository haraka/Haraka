import { expect, OPERATOR, signIn, test, unique } from './fixtures.ts'

test.use({ auditOptions: { ipv4: ['203.0.114.7'], port25: 'closed', label: 'port25-closed' } })

test('AD-DNS-003: outbound port 25 that cannot be opened is a warning, not a failure of the report', async ({
  page,
  operator,
}) => {
  const domain = `${unique('p25')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await page.getByRole('button', { name: 'Check DNS' }).click()
  const row = page.getByRole('table', { name: 'DNS check' }).locator('tr[data-check=port25]')
  await expect(row).toHaveAttribute('data-status', 'warn')
  await expect(row.getByText('Warning', { exact: true })).toBeVisible()
  await expect(row).toContainText('Outbound port 25')
  await expect(row).toContainText('optional')
  const report = await operator.onboard.doctor(domain)
  expect(report.checks.find((c) => c.id === 'port25')?.message).toBeTruthy()
  await expect(row).toContainText(report.checks.find((c) => c.id === 'port25')?.message as string)
})
