import { readFile } from 'node:fs/promises'
import type { Page } from '@playwright/test'
import {
  evidence,
  expect,
  OPERATOR,
  publish,
  signIn,
  TENANT,
  TENANT_ADMIN,
  test,
  unique,
  zoneRecords,
} from './fixtures.ts'

test.use({ auditOptions: { ipv4: ['203.0.114.7'] } })

const LABELS: Record<string, string> = {
  mx: 'MX',
  a: 'A',
  spf: 'SPF',
  dkim: 'DKIM',
  dmarc: 'DMARC',
  'mta-sts': 'MTA-STS',
  'mta-sts-host': 'MTA-STS host',
  'tls-rpt': 'TLS-RPT',
  autoconfig: 'Autoconfig',
  autodiscover: 'Autodiscover',
  srv: 'SRV',
  txt: 'txt',
}

async function operatorPage(page: Page) {
  await signIn(page, OPERATOR.username, OPERATOR.password)
}

test('AD-DNS-001: the records table: counts, label, optional badge, purpose, type, name, value, TTL and copy buttons', async ({
  page,
  context,
  operator,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const domain = `${unique('rec')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'rsa-sha256', 2048)
  const records = await operator.onboard.records(domain)
  await operatorPage(page)
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'DNS records', exact: true })
  const required = records.filter((r) => r.required).length
  await expect(card.getByText(`${required} required`, { exact: true })).toBeVisible()
  await expect(card.getByText(`${records.length - required} optional`, { exact: true })).toBeVisible()
  await expect(card).toContainText('Copy all records in zone-file form, or each value below.')
  const table = card.getByRole('table', { name: 'DNS records to publish' })
  await expect(table.getByRole('columnheader')).toHaveText(['Record', 'Type', 'Name', 'Value', 'TTL'])
  await expect(table.locator('tbody tr')).toHaveCount(records.length)
  for (const r of records) {
    const row = table.locator(`tr[data-record="${r.id}"]`)
    const label = LABELS[r.id.split(':')[0] as string] as string
    expect(label, r.id).toBeTruthy()
    await expect(row.getByRole('rowheader')).toContainText(label)
    await expect(row.getByRole('rowheader')).toContainText(r.purpose)
    if (r.required) await expect(row.getByRole('rowheader')).not.toContainText('optional')
    else await expect(row.getByRole('rowheader').getByText('optional', { exact: true })).toBeVisible()
    await expect(row.getByRole('cell').nth(0)).toHaveText(r.type)
    await expect(row.getByRole('cell').nth(1)).toContainText(r.name)
    await expect(row.getByRole('cell').nth(2)).toContainText(r.value)
    await expect(row.getByRole('cell').nth(3)).toHaveText(String(r.ttl))
  }
  const dkim = records.find((r) => r.id.startsWith('dkim:'))
  expect(dkim?.value.length).toBeGreaterThan(255)
  const row = table.locator(`tr[data-record="${dkim?.id}"]`)
  await row.getByRole('button', { name: /^Copy DKIM .* name$/ }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(dkim?.name)
  await row.getByRole('button', { name: /^Copy DKIM .* value$/ }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(dkim?.value)
  const spf = records.find((r) => r.id === 'spf')
  await table.locator('tr[data-record=spf]').getByRole('button', { name: 'Copy SPF value' }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(spf?.value)
})

test('AD-DNS-001: a tenant admin sees the same records table for its own domain', async ({
  browser,
  suite,
  operator,
}) => {
  await operator.onboard.generateDkim(TENANT.domain, 'ed25519-sha256').catch(() => undefined)
  const context = await browser.newContext({ baseURL: suite.url })
  const tenant = await context.newPage()
  await signIn(tenant, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await tenant.goto(`/admin/#/domains/${TENANT.domain}`)
  const records = await operator.onboard.records(TENANT.domain)
  const table = tenant.getByRole('table', { name: 'DNS records to publish' })
  await expect(table.locator('tbody tr')).toHaveCount(records.length)
  await expect(table.locator('tr[data-record=mx]')).toContainText('mail.admin.test')
  await context.close()
})

test('AD-DNS-002: Copy all records and Download zone file give RFC 1035 lines: dotted targets, TXT in strings of at most 255 octets', async ({
  page,
  context,
  operator,
}, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const domain = `${unique('zone')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'rsa-sha256', 4096)
  const records = await operator.onboard.records(domain)
  await operatorPage(page)
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'DNS records', exact: true })
  await card.getByRole('button', { name: 'Copy all records as a zone file' }).click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  const lines = copied.split('\n')
  expect(lines).toHaveLength(records.length)
  for (const [i, r] of records.entries()) {
    const line = lines[i] as string
    const [name, ttl, cls, type, ...rest] = line.split(' ')
    expect([name, ttl, cls, type]).toEqual([`${r.name}.`, String(r.ttl), 'IN', r.type])
    const value = rest.join(' ')
    if (r.type === 'TXT') {
      const strings = [...value.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => (m[1] as string).replace(/\\(.)/g, '$1'))
      expect(
        strings.map((x) => x.length).every((n) => n <= 255),
        r.id,
      ).toBe(true)
      expect(strings.join(''), r.id).toBe(r.value)
      expect(value.replace(/"(?:[^"\\]|\\.)*"/g, '').trim(), 'only quoted strings').toBe('')
    } else if (['MX', 'SRV', 'CNAME'].includes(r.type)) {
      expect(value, r.id).toBe(r.value.endsWith('.') ? r.value : `${r.value}.`)
    } else expect(value, r.id).toBe(r.value)
  }
  const dkim = records.find((r) => r.id.startsWith('dkim:'))
  expect((dkim?.value.length ?? 0) > 510).toBe(true)
  const split = lines.find((l) => l.includes('._domainkey.')) as string
  expect(split.match(/" "/g)?.length).toBeGreaterThanOrEqual(2)

  const download = page.waitForEvent('download')
  await card.getByRole('button', { name: 'Download zone file' }).click()
  const file = await download
  expect(file.suggestedFilename()).toBe(`${records[0]?.name}.zone`)
  expect(await readFile(await file.path(), 'utf8')).toBe(`${copied}\n`)
  info.annotations.push({ type: 'note', description: 'download is named after the first record (the MX at the apex)' })
})

test('AD-DNS-005: the /dns and /publish links scroll to their cards', async ({ page, operator, suite }) => {
  test.fail(true, 'BUG a2-domains-03: #/domains/<d>/dns and /publish do not scroll to the DNS check and Publish cards')
  const domain = `${unique('scroll')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await publish(suite, zoneRecords(domain, 'ns-7.awsdns-07.com'))
  await operator.onboard.doctor(domain)
  await operatorPage(page)
  await page.setViewportSize({ width: 1300, height: 700 })
  const inView = async (name: string) => {
    const box = await page.getByRole('region', { name, exact: true }).first().boundingBox()
    return box !== null && box.y >= 0 && box.y < 400
  }
  await page.goto(`/admin/#/domains/${domain}/publish`)
  await expect(page.getByRole('region', { name: 'Publish DNS records' })).toBeVisible()
  await page.waitForTimeout(500)
  const publishShown = await inView('Publish DNS records')
  await evidence(page, 'a2-domains-03')
  expect(publishShown, 'the Publish card is at the top of the window').toBe(true)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await expect(page.getByRole('table', { name: 'DNS check' })).toBeVisible()
  expect(await inView('DNS check'), 'the DNS check card is at the top of the window').toBe(true)
})

test.describe('the DNS host sentence of the Publish card', () => {
  const cases = [
    {
      name: 'a known host with an API',
      ns: 'ns-7.awsdns-07.com',
      text: /Your DNS is hosted at Amazon Route 53 \(zone .+\)\./,
    },
    {
      name: 'a known host without an API',
      ns: 'ns01.domaincontrol.com',
      text: /Your DNS is hosted at GoDaddy \(zone .+\)\./,
    },
    {
      name: 'a host we do not know',
      ns: 'ns1.unknownhost.test',
      text: /Your DNS host is not one we know \(zone .+, name servers ns1\.unknownhost\.test\)\./,
    },
  ]
  for (const c of cases)
    test(`AD-DNS-008: ${c.name}`, async ({ page, operator, suite }) => {
      const domain = `${unique('host')}.test`
      await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
      await publish(suite, zoneRecords(domain, c.ns))
      await operatorPage(page)
      await page.goto(`/admin/#/domains/${domain}`)
      const card = page.getByRole('region', { name: 'Publish DNS records' })
      await expect(card.locator('.dns-host')).toHaveText(c.text)
      if (c.name === 'a host we do not know') {
        await expect(card).toContainText('Add the records below at your DNS host')
        await expect(card.getByRole('button', { name: 'Preview changes' })).toHaveCount(0)
      }
      if (c.name === 'a known host without an API') {
        await expect(card.getByRole('link', { name: 'GoDaddy' })).toHaveAttribute('href', /godaddy\.com/)
        await expect(card.getByRole('link', { name: 'GoDaddy' })).toHaveAttribute('target', '_blank')
        await expect(card.getByRole('link', { name: 'GoDaddy' })).toHaveAttribute('rel', /noopener/)
      }
    })

  test('AD-DNS-008: no zone answers for the domain', async ({ page, operator }) => {
    const domain = `${unique('nozone')}.test`
    await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
    await operatorPage(page)
    await page.goto(`/admin/#/domains/${domain}`)
    const card = page.getByRole('region', { name: 'Publish DNS records' })
    await expect(card.locator('.dns-host')).toHaveText(
      `No DNS zone answers for ${domain}: check that the domain is registered and has name servers.`,
    )
    await expect(card).toContainText('Add the records below at your DNS host')
  })
})
