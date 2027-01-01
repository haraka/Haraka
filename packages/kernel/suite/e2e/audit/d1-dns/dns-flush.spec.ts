import { davRedirects, healthyHttps } from '../a2-domains/support/onboard-service.ts'
import { clearZone, expect, OPERATOR, publish, signIn, test, unique, zoneRecords } from './fixtures.ts'

test.use({ auditOptions: { ipv4: ['203.0.114.7'], port25: 'open', resolvers: true, flush: true, label: 'd1-flush' } })

test('AD-DNSX-007: a Re-check clears this server’s resolver of the names it holds "no record" for, and shows the fresh answer', async ({
  page,
  operator,
  suite,
}) => {
  await clearZone(suite)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const domain = `${unique('flush')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const records = await operator.onboard.records(domain)
  await publish(suite, [
    ...zoneRecords(domain),
    ...records,
    { name: '7.114.0.203.in-addr.arpa', type: 'PTR', value: 'mail.admin.test' },
  ])
  healthyHttps().add(domain)
  davRedirects(true)
  await fetch(`${suite.url}/__test/dns/hold`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ names: records.map((r) => r.name).filter((n) => n.endsWith(domain)) }),
  })
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await page.getByRole('button', { name: /^(Re-check DNS|Check DNS)$/ }).click()
  const table = page.getByRole('table', { name: 'DNS check' })
  await expect(table).toBeVisible()
  await expect(page.getByRole('region', { name: 'DNS check', exact: true }).getByRole('status')).toContainText(
    'All required records are right',
  )
  await expect(table.locator('tr[data-check=spf]')).toHaveAttribute('data-status', 'ok')
  await expect(table.locator('li[data-source]')).toHaveCount(0)
  expect(suite.flushes).toEqual([[domain]])
})
