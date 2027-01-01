import type { Page } from '@playwright/test'
import { clearZone, evidence, expect, OPERATOR, publish, signIn, test, unique, zoneRecords } from './fixtures.ts'
import { davRedirects, healthyHttps } from './support/onboard-service.ts'

test.use({ auditOptions: { ipv4: ['203.0.114.7'], port25: 'open' } })

const PTR = { name: '7.114.0.203.in-addr.arpa', type: 'PTR', value: 'mail.admin.test' }

test.beforeEach(async ({ page, suite }) => {
  await clearZone(suite)
  await signIn(page, OPERATOR.username, OPERATOR.password)
})

/** Opens the domain's page and runs its DNS check; the table of the result. */
async function runCheck(page: Page, domain: string) {
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await page.getByRole('button', { name: /^(Re-check DNS|Check DNS)$/ }).click()
  const table = page.getByRole('table', { name: 'DNS check' })
  await expect(table).toBeVisible()
  return table
}

const summary = (page: Page) => page.getByRole('region', { name: 'DNS check', exact: true }).getByRole('status')

test('AD-DNS-003: a healthy domain: every check ok, summary "All required records are right", counts and time', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('ok')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await publish(suite, [...zoneRecords(domain), ...(await operator.onboard.records(domain)), PTR])
  healthyHttps().add(domain)
  davRedirects(true)
  const table = await runCheck(page, domain)
  const checks = (await operator.onboard.doctor(domain)).checks
  expect(checks.map((c) => c.status)).not.toContain('missing')
  for (const c of checks) await expect(table.locator(`tr[data-check="${c.id}"]`)).toHaveAttribute('data-status', 'ok')
  // every kind of check the inventory lists that this server can make is there
  const ids = checks.map((c) => c.id)
  for (const id of [
    'mx',
    'spf',
    'dmarc',
    'mta-sts',
    'mta-sts-host',
    'tls-rpt',
    'autoconfig',
    'autodiscover',
    'port25',
    'mta-sts-policy',
    'well-known:caldav',
    'well-known:carddav',
  ])
    expect(ids, id).toContain(id)
  expect(ids.some((i) => i.startsWith('dkim:'))).toBe(true)
  expect(ids.some((i) => i.startsWith('a:'))).toBe(true)
  expect(ids.some((i) => i.startsWith('srv:'))).toBe(true)
  expect(ids.some((i) => i.startsWith('ptr:'))).toBe(true)
  await expect(summary(page)).toContainText('All required records are right')
  await expect(summary(page)).toContainText(`${checks.length} ok`)
  await expect(summary(page)).toContainText(/checked \d{4}-\d\d-\d\d \d\d:\d\d UTC/)
  await expect(table.getByRole('columnheader')).toHaveText(['Check', 'Status', 'Found', 'What to do'])
  await expect(table.locator('tr[data-check=spf] [class*=badge]')).toHaveText('OK')
  await expect(table.locator('tr[data-check=port25]')).toHaveAttribute('data-status', 'ok')
  await expect(table.locator('tr[data-check=mx]')).toContainText('mail.admin.test')
})

test('AD-DNS-003: missing and wrong records: status badge, what was found, what to do, the exact fix and its copy button', async ({
  page,
  context,
  operator,
  suite,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const domain = `${unique('bad')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const records = await operator.onboard.records(domain)
  const keep = records.filter((r) => !['mx', 'spf', 'dmarc'].includes(r.id))
  await publish(suite, [
    ...zoneRecords(domain),
    ...keep,
    { name: domain, type: 'MX', value: '10 mx.elsewhere.test' },
    { name: domain, type: 'TXT', value: 'v=spf1 include:_spf.elsewhere.test -all' },
    { name: PTR.name, type: 'PTR', value: 'someone.else.test' },
  ])
  const report = await operator.onboard.doctor(domain)
  const status = (id: string) => report.checks.find((c) => c.id === id)
  expect(status('mx')?.status).toBe('wrong')
  expect(status('spf')?.status).toBe('warn')
  expect(status('dmarc')?.status).toBe('missing')
  expect(status('ptr:203.0.114.7')?.status).toBe('wrong')

  const table = await runCheck(page, domain)
  await expect(summary(page)).toContainText('Needs attention')
  const mx = table.locator('tr[data-check=mx]')
  await expect(mx).toHaveAttribute('data-status', 'wrong')
  await expect(mx.getByText('Wrong', { exact: true })).toBeVisible()
  await expect(mx).toContainText('mx.elsewhere.test')
  const spf = table.locator('tr[data-check=spf]')
  await expect(spf).toHaveAttribute('data-status', 'warn')
  await expect(spf.getByText('Warning', { exact: true })).toBeVisible()
  await expect(spf).toContainText(status('spf')?.message as string)
  await expect(spf).toContainText('ip4:203.0.114.7')
  await spf.getByRole('button', { name: 'Copy SPF fix' }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(status('spf')?.fix)
  expect(status('spf')?.fix).toContain('include:_spf.elsewhere.test')
  const dmarc = table.locator('tr[data-check=dmarc]')
  await expect(dmarc.getByText('Missing', { exact: true })).toBeVisible()
  await expect(dmarc).toContainText(status('dmarc')?.message as string)
  await expect(dmarc.getByRole('button', { name: 'Copy DMARC fix' })).toBeVisible()
  const ptr = table.locator('tr[data-check="ptr:203.0.114.7"]')
  await expect(ptr).toHaveAttribute('data-status', 'wrong')
  await expect(ptr).toContainText('someone.else.test')
  await expect(ptr).toContainText('Reverse DNS (PTR)')
  await expect(summary(page)).toContainText(/\d+ missing/)
  await expect(summary(page)).toContainText(/\d+ wrong/)
  // ok rows show no fix
  await expect(table.locator('tr[data-check="a:mail.admin.test:203.0.114.7"]').getByRole('button')).toHaveCount(0)
})

test('AD-DNS-003 / AD-DNS-019: reverse DNS: absent, other name, no forward record, then right', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('ptr')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const records = await operator.onboard.records(domain)
  const withoutA = records.filter((r) => !r.id.startsWith('a:'))
  await publish(suite, [...zoneRecords(domain), ...withoutA])
  const row = 'tr[data-check="ptr:203.0.114.7"]'
  let table = await runCheck(page, domain)
  await expect(table.locator(row)).toHaveAttribute('data-status', 'missing')
  await expect(table.locator(row)).toContainText('mail.admin.test')
  await expect(table.locator(row).getByRole('button', { name: /^Copy .* fix$/ })).toBeVisible()
  await expect(summary(page)).toContainText('Needs attention')

  // the PTR names this server, but the name has no A record: not forward-confirmed
  await publish(suite, [PTR])
  table = await runCheck(page, domain)
  await expect(table.locator(row)).toHaveAttribute('data-status', 'wrong')
  await expect(table.locator(row)).toContainText('203.0.114.7')

  await publish(
    suite,
    records.filter((r) => r.id.startsWith('a:')),
  )
  table = await runCheck(page, domain)
  await expect(table.locator(row)).toHaveAttribute('data-status', 'ok')
  await expect(table.locator(row)).toContainText('mail.admin.test')
})

test('AD-DNS-003: a record right on the name servers is OK while a resolver cache still hides it: a neutral note, not a warning', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('pend')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const records = await operator.onboard.records(domain)
  await publish(suite, [...zoneRecords(domain), ...records, PTR])
  const hold = await fetch(`${suite.url}/__test/dns/hold`, {
    method: 'POST',
    body: JSON.stringify({ names: [domain] }),
  })
  expect(hold.ok).toBe(true)
  try {
    const table = await runCheck(page, domain)
    const mx = table.locator('tr[data-check=mx]')
    await expect(mx).toHaveAttribute('data-status', 'ok')
    await expect(mx).toHaveAttribute('data-visible', 'false')
    await expect(mx.locator('[data-chip=propagating]')).toHaveText('Propagating')
    await expect(mx.locator('[data-propagation]')).toContainText(
      /Some resolvers still serve the old answer for about \d+ more minutes?/,
    )
    await expect(summary(page)).toContainText('All required records are right')
    await expect(summary(page)).toContainText(/\d+ records? still propagating/)
    await expect(table.locator('tr[data-status=warn], tr[data-status=pending]')).toHaveCount(0)
  } finally {
    await fetch(`${suite.url}/__test/dns/hold`, { method: 'DELETE' })
  }
})

test.describe('a zone that answers SERVFAIL', () => {
  // the Publish card cannot find the DNS host either: its 502 is the correct answer
  test.use({ expectedErrors: { patterns: [/http 502/, /status of 502/] } })

  test('AD-DNS-003: names that fail to resolve show "Could not check" with the lookup, the resolver and the reason', async ({
    page,
    operator,
  }) => {
    const domain = `${unique('fail')}.defer.test`
    await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
    const table = await runCheck(page, domain)
    await expect(table.locator('tr[data-check=mx]')).toHaveAttribute('data-status', 'unknown')
    await expect(table.locator('tr[data-check=mx]').getByText('Could not check', { exact: true })).toBeVisible()
    await expect(table.locator('tr[data-check=mx]')).toContainText(
      `Could not look up MX ${domain} (this server's resolver)`,
    )
    await expect(table.locator('tr[data-check=mx]')).toContainText('SERVFAIL')
    await expect(summary(page)).toContainText(/\d+ could not be checked/)
  })
})

test('AD-DNS-003: traps: a CNAME at the domain, more than ten SPF lookups, DMARC enforced before the DKIM key is published', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('trap')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const records = await operator.onboard.records(domain)
  const includes = Array.from({ length: 11 }, (_, i) => `include:i${i}.example.test`).join(' ')
  await publish(suite, [
    ...zoneRecords(domain),
    ...records.filter((r) => r.id !== 'spf' && !r.id.startsWith('dkim:')),
    { name: domain, type: 'TXT', value: `v=spf1 ip4:203.0.114.7 ${includes} -all` },
    { name: domain, type: 'CNAME', value: 'elsewhere.example.test' },
    PTR,
  ])
  const table = await runCheck(page, domain)
  const lookups = table.locator('tr[data-check=spf-lookups]')
  await expect(lookups).toHaveAttribute('data-status', 'wrong')
  await expect(lookups).toContainText('SPF lookups')
  await expect(lookups).toContainText('10')
  const apex = table.locator('tr[data-check=apex-cname]')
  await expect(apex).toHaveAttribute('data-status', 'wrong')
  await expect(apex).toContainText('CNAME at the domain')
  await expect(apex).toContainText('elsewhere.example.test')
  const alignment = table.locator('tr[data-check=dmarc-dkim]')
  await expect(alignment).toHaveAttribute('data-status', 'wrong')
  await expect(alignment).toContainText('DMARC before DKIM')
  await evidence(page, 'a2-domains-obs-traps')
})

test('AD-DNS-003: the optional HTTPS checks: unreachable policy and DAV redirects show as lookup failures that do not fail the report', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('https')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await publish(suite, [...zoneRecords(domain), ...(await operator.onboard.records(domain)), PTR])
  const table = await runCheck(page, domain)
  for (const id of ['mta-sts-policy', 'well-known:caldav', 'well-known:carddav']) {
    const row = table.locator(`tr[data-check="${id}"]`)
    await expect(row).toHaveAttribute('data-status', 'error')
    await expect(row).toContainText('optional')
  }
  await expect(summary(page)).toContainText('All required records are right')
})
