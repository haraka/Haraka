import type { Page } from '@playwright/test'
import { davRedirects, healthyHttps } from '../a2-domains/support/onboard-service.ts'
import { type Api, clearZone, expect, OPERATOR, publish, signIn, test, unique, zoneRecords } from './fixtures.ts'

test.use({
  auditOptions: { ipv4: ['203.0.114.7'], port25: 'open', resolvers: true, label: 'd1-dns' },
  // AD-DNSX-005 fails this server's own resolver: the page's DNS-host card gets a 502 too
  expectedErrors: { patterns: [/502/] },
})

const PTR = { name: '7.114.0.203.in-addr.arpa', type: 'PTR', value: 'mail.admin.test' }

test.beforeEach(async ({ page, suite }) => {
  await clearZone(suite)
  await signIn(page, OPERATOR.username, OPERATOR.password)
})

/** A published domain whose names the given caches still hold as "no record"; its record names. */
async function published(suite: Parameters<typeof publish>[0], operator: Api, domain: string): Promise<string[]> {
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const records = await operator.onboard.records(domain)
  await publish(suite, [...zoneRecords(domain), ...records, PTR])
  healthyHttps().add(domain)
  davRedirects(true)
  // the mail host's own record is older than this domain: only the domain's names have a cached "no record"
  return [...new Set(records.map((r) => r.name).filter((n) => n.endsWith(domain)))]
}

const hold = (suite: { url: string }, body: object) =>
  fetch(`${suite.url}/__test/dns/hold`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

async function recheck(page: Page, domain: string) {
  await page.goto(`/admin/#/domains/${domain}`)
  const done = page.waitForResponse(
    (r) => r.url().endsWith(`/domains/${domain}/doctor`) && r.request().method() === 'GET',
  )
  await page.getByRole('button', { name: /^(Re-check DNS|Check DNS)$/ }).click()
  await done
  const table = page.getByRole('table', { name: 'DNS check' })
  await expect(table).toBeVisible()
  return table
}

const summary = (page: Page) => page.getByRole('region', { name: 'DNS check', exact: true }).getByRole('status')
const source = (table: ReturnType<Page['locator']>, id: string, who: string) =>
  table.locator(`tr[data-check=${id}] li[data-source="${who}"]`)

test('AD-DNSX-001: a stale "no record" cache on this server is a note: the name servers and another resolver agree, so the check is green', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('stale')}.test`
  const names = await published(suite, operator, domain)
  await hold(suite, { names })
  const table = await recheck(page, domain)
  await expect(summary(page)).toContainText('All required records are right')
  await expect(table.locator('tr[data-status=ok]')).toHaveCount((await operator.onboard.doctor(domain)).checks.length)
  const spf = table.locator('tr[data-check=spf]')
  await expect(spf).toContainText('v=spf1')
  await expect(source(table, 'spf', 'authority')).toContainText(`Name servers of ${domain} has the record`)
  await expect(source(table, 'spf', '172.31.0.2')).toContainText('Resolver 172.31.0.2 has the record')
  const local = source(table, 'spf', '127.0.0.1')
  await expect(local).toHaveAttribute('data-sight', 'missing')
  await expect(local).toContainText(
    'This server’s resolver (127.0.0.1) has no such record: a cached answer, for about 5 more minutes',
  )
})

test('AD-DNSX-002: no independent resolver sees it yet: published, not yet visible, with what the name servers hold in Found', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('wait')}.test`
  const names = await published(suite, operator, domain)
  await hold(suite, { names })
  await hold(suite, { names, resolver: '172.31.0.2', ttl: 120 })
  const table = await recheck(page, domain)
  await expect(summary(page)).toContainText('Waiting for DNS caches')
  const spf = table.locator('tr[data-check=spf]')
  await expect(spf).toHaveAttribute('data-status', 'pending')
  await expect(spf.getByText('Published, not yet visible', { exact: true })).toBeVisible()
  await expect(spf.locator('td').nth(1)).toContainText('v=spf1 ip4:203.0.114.7')
  await expect(spf.locator('td').nth(1)).not.toHaveText('—')
  await expect(spf).toContainText('up to 2 minutes')
  await expect(source(table, 'spf', '172.31.0.2')).toContainText('about 2 more minutes')
})

test('AD-DNSX-003: every Re-check asks again: the answer changes as soon as the caches do', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('again')}.test`
  const names = await published(suite, operator, domain)
  await hold(suite, { names })
  await hold(suite, { names, resolver: '172.31.0.2' })
  const table = await recheck(page, domain)
  await expect(table.locator('tr[data-check=spf]')).toHaveAttribute('data-status', 'pending')
  const asked: string[] = []
  page.on('request', (r) => r.url().endsWith('/doctor') && asked.push(r.url()))
  await fetch(`${suite.url}/__test/dns/hold`, { method: 'DELETE' })
  await page.getByRole('button', { name: 'Re-check DNS' }).click()
  await expect(table.locator('tr[data-check=spf]')).toHaveAttribute('data-status', 'ok')
  await expect(summary(page)).toContainText('All required records are right')
  expect(asked).toHaveLength(1)
})

test('AD-DNSX-004: a resolver that answers SERVFAIL is named with the lookup and the reason, and does not fail the check', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('servfail')}.test`
  await published(suite, operator, domain)
  await fetch(`${suite.url}/__test/dns/fail`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resolver: '172.31.0.2', fail: 'DNS_SERVFAIL' }),
  })
  const table = await recheck(page, domain)
  await expect(summary(page)).toContainText('All required records are right')
  const failed = source(table, 'spf', '172.31.0.2')
  await expect(failed).toHaveAttribute('data-sight', 'unknown')
  await expect(failed).toContainText(`Resolver 172.31.0.2 lookup failed (TXT ${domain}): SERVFAIL answer`)
  await expect(source(table, 'spf', '127.0.0.1')).toHaveAttribute('data-sight', 'seen')
})

test('AD-DNSX-005: when no resolver can answer, records are "Could not check": amber, never "Missing", and the page says which lookup failed where', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('allfail')}.test`
  await published(suite, operator, domain)
  for (const resolver of ['local', '172.31.0.2'])
    await fetch(`${suite.url}/__test/dns/fail`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resolver, fail: 'DNS_SERVFAIL' }),
    })
  const table = await recheck(page, domain)
  await expect(summary(page)).toContainText('Some lookups failed')
  const spf = table.locator('tr[data-check=spf]')
  await expect(spf).toHaveAttribute('data-status', 'unknown')
  await expect(spf.getByText('Could not check', { exact: true })).toBeVisible()
  await expect(table.locator('tr[data-status=missing], tr[data-status=wrong]')).toHaveCount(0)
  await expect(source(table, 'spf', '127.0.0.1')).toContainText('lookup failed')
  await expect(source(table, 'spf', '172.31.0.2')).toContainText('SERVFAIL answer')
  await expect(source(table, 'spf', 'authority')).toHaveAttribute('data-sight', 'seen')
})

test('AD-DNSX-006: the sources and the waiting state are in the person’s language', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('fr')}.test`
  const names = await published(suite, operator, domain)
  await hold(suite, { names })
  await page.goto(`/admin/?lang=fr-CA#/domains/${domain}`)
  await page.getByRole('button', { name: /^(Vérifier le DNS|Revérifier le DNS)$/ }).click()
  const table = page.getByRole('table', { name: 'Vérification DNS' })
  await expect(table).toBeVisible()
  await expect(source(table, 'spf', '127.0.0.1')).toContainText(
    'Résolveur de ce serveur (127.0.0.1) n’a pas cet enregistrement\u00a0: réponse en cache, encore environ 5 minutes',
  )
  await expect(source(table, 'spf', 'authority')).toContainText(`Serveurs de noms de ${domain} a l’enregistrement`)
})
