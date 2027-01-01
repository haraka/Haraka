import type { Page } from '@playwright/test'
import { CLOUDFLARE_TOKEN, ROUTE53_KEY } from './support/suite.ts'
import {
  clearZone,
  expect,
  OPERATOR,
  publish,
  signIn,
  TENANT,
  TENANT_ADMIN,
  test,
  unique,
  type Api,
  zoneRecords,
} from './fixtures.ts'
import type { AuditSuite } from './support/suite.ts'

test.use({ auditOptions: { ipv4: ['203.0.114.7'] } })

const card = (page: Page) => page.getByRole('region', { name: 'Publish DNS records' })

test.beforeEach(async ({ suite }) => clearZone(suite))

/** A domain whose DNS is at the fake Route 53 (an empty hosted zone), with a DKIM key. */
async function route53Domain(
  suite: AuditSuite,
  operator: Api,
  opts: {
    name?: string
    tenant?: string | null
    sets?: { name: string; type: string; ttl: number; values: string[] }[]
  } = {},
): Promise<string> {
  const domain = opts.name ?? `${unique('r53')}.test`
  if (!opts.name) await operator.directory.putDomain({ name: domain, tenant: opts.tenant ?? null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256').catch(() => undefined)
  await publish(suite, zoneRecords(domain, 'ns-7.awsdns-07.com'))
  // credentials belong to the tenant and are shared by its domains: start from none
  expect((await operator.raw('DELETE', `/onboard/domains/${domain}/publish/credentials`)).status).toBe(204)
  const zone = { id: `Z${unique('')}`.toUpperCase(), name: domain, sets: opts.sets ?? [] }
  expect((await fetch(`${suite.url}/__test/route53`, { method: 'POST', body: JSON.stringify(zone) })).ok).toBe(true)
  return domain
}

async function cloudflareDomain(suite: AuditSuite, operator: Api): Promise<string> {
  const domain = `${unique('cf')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await publish(suite, zoneRecords(domain, 'bob.ns.cloudflare.com'))
  const zone = { id: `cf${unique('')}`, name: domain, records: [] }
  expect((await fetch(`${suite.url}/__test/cloudflare`, { method: 'POST', body: JSON.stringify(zone) })).ok).toBe(true)
  return domain
}

async function saveKeys(page: Page) {
  await card(page).getByLabel('Access key ID').fill(ROUTE53_KEY.accessKeyId)
  await card(page).getByLabel('Secret access key').fill(ROUTE53_KEY.secretAccessKey)
  await card(page).getByRole('button', { name: 'Save credentials' }).click()
  await expect(card(page)).toContainText('Publishing with the Route 53 access key')
}

test("AD-DNS-010: the operator may publish with the server's own AWS role; its summary says so", async ({
  page,
  operator,
  suite,
}) => {
  const domain = await route53Domain(suite, operator)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await card(page).getByLabel("This server's AWS role (EC2 instance profile)").check()
  await expect(card(page).getByLabel('Access key ID')).toHaveCount(0)
  await expect(card(page).getByLabel('Secret access key')).toHaveCount(0)
  await card(page).getByRole('button', { name: 'Save credentials' }).click()
  await expect(card(page)).toContainText("Publishing with this server's AWS role.")
  await expect(card(page).getByRole('button', { name: 'Preview changes' })).toBeVisible()
})

test('AD-DNS-010: a tenant admin is offered the AWS role, and the server refuses it', async ({
  browser,
  operator,
  suite,
}) => {
  const domain = await route53Domain(suite, operator, { tenant: TENANT.id })
  const context = await browser.newContext({ baseURL: suite.url })
  const page = await context.newPage()
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await card(page).getByLabel("This server's AWS role (EC2 instance profile)").check()
  await card(page).getByRole('button', { name: 'Save credentials' }).click()
  await expect(card(page).getByRole('alert')).toContainText("the server's own AWS identity is the operator's")
  await expect(card(page)).not.toContainText("Publishing with this server's AWS role.")
  await context.close()
})

test('AD-DNS-011: Cloudflare: a wrong token is refused, the right one is stored masked, then the records are published', async ({
  page,
  operator,
  suite,
}) => {
  const domain = await cloudflareDomain(suite, operator)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await expect(card(page).locator('.dns-host')).toHaveText(
    new RegExp(`Your DNS is hosted at Cloudflare \\(zone ${domain}\\)\\.`),
  )
  await expect(card(page)).toContainText('Zone · DNS · Edit')
  await expect(card(page).getByLabel('API token')).toHaveAttribute('type', 'password')
  await card(page).getByLabel('API token').fill('wrong-token-0123456789abcdef')
  await card(page).getByRole('button', { name: 'Save credentials' }).click()
  await expect(card(page).getByRole('alert')).toBeVisible()
  await card(page).getByLabel('API token').fill(CLOUDFLARE_TOKEN)
  await card(page).getByRole('button', { name: 'Save credentials' }).click()
  const summary = card(page).locator('.publish-creds')
  await expect(summary).toContainText('Publishing with the Cloudflare API token')
  await expect(summary).not.toContainText(CLOUDFLARE_TOKEN)
  await expect(page.getByRole('status').filter({ hasText: 'Cloudflare credentials saved' })).toBeVisible()

  await card(page).getByRole('button', { name: 'Preview changes' }).click()
  const changes = card(page).getByRole('table', { name: 'DNS changes' })
  await expect(changes.locator('tr[data-change=mx]')).toHaveAttribute('data-kind', 'create')
  await card(page)
    .getByRole('button', { name: /^Apply \d+ changes?$/ })
    .click()
  const wait = page.getByRole('dialog', { name: 'Publishing DNS records' })
  await expect(wait).toContainText('Every record is published and visible')
  await wait.getByRole('button', { name: 'Done' }).click()
  const check = page.getByRole('table', { name: 'DNS check' })
  await expect(check.locator('[data-check=mx]')).toHaveAttribute('data-status', 'ok')
  await expect(check.locator('[data-check=spf]')).toHaveAttribute('data-status', 'ok')
  const zone = suite.cloudflare.zones.find((z) => z.name === domain)
  expect(zone?.records.map((r) => r.type).sort()).toEqual(expect.arrayContaining(['MX', 'TXT']))
})

test('AD-DNS-012: Change reopens the form (Cancel closes it); Forget asks, Cancel keeps, Confirm forgets and drops the preview', async ({
  page,
  operator,
  suite,
}) => {
  const domain = await route53Domain(suite, operator)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await saveKeys(page)
  await card(page).getByRole('button', { name: 'Preview changes' }).click()
  await expect(card(page).getByRole('table', { name: 'DNS changes' })).toBeVisible()

  await card(page).getByRole('button', { name: 'Change credentials' }).click()
  await expect(card(page).getByLabel('Access key ID')).toBeVisible()
  await expect(card(page).getByLabel('Access key ID')).toHaveValue('')
  await card(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(card(page).getByLabel('Access key ID')).toHaveCount(0)
  await expect(card(page)).toContainText('Publishing with the Route 53 access key')

  await card(page).getByRole('button', { name: 'Forget' }).click()
  await expect(card(page)).toContainText('Forget these credentials?')
  await card(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(card(page)).toContainText('Publishing with the Route 53 access key')
  await card(page).getByRole('button', { name: 'Forget' }).click()
  await card(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(card(page).getByLabel('Access key ID')).toBeVisible()
  await expect(card(page).getByLabel('Access key ID')).toHaveValue('')
  await expect(card(page).getByLabel('Secret access key')).toHaveValue('')
  await expect(card(page).getByRole('table', { name: 'DNS changes' })).toHaveCount(0)
  expect((await operator.onboard.publishInfo(domain)).credentials).toBeNull()

  // Change with new keys replaces the stored ones
  await saveKeys(page)
  await card(page).getByRole('button', { name: 'Change credentials' }).click()
  await card(page).getByLabel('Access key ID').fill('AKIAWRONGWRONGWRONG1')
  await card(page).getByLabel('Secret access key').fill('wrongSecret/butWellFormed+01')
  await card(page).getByRole('button', { name: 'Save credentials' }).click()
  await expect(card(page).getByRole('alert')).toContainText('Route 53 refused the credentials')
  await card(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(card(page)).toContainText('Publishing with the Route 53 access key AKIA…ITE1')
})

test('AD-DNS-013: the preview names each change: create, conflict with what is there now, merge of an SPF, and a record outside the zone left by hand', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('prev')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await route53Domain(suite, operator, {
    name: domain,
    sets: [
      { name: `${domain}.`, type: 'MX', ttl: 300, values: ['5 mx.elsewhere.test.'] },
      { name: `${domain}.`, type: 'TXT', ttl: 300, values: ['"v=spf1 include:_spf.elsewhere.test ~all"'] },
    ],
  })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await saveKeys(page)
  const button = card(page).getByRole('button', { name: /Preview/ })
  await expect(button).toHaveText('Preview changes')
  await button.click()
  await expect(button).toHaveText('Preview again')
  const changes = card(page).getByRole('table', { name: 'DNS changes' })
  await expect(changes.getByRole('columnheader')).toHaveText(['Change', 'Record', 'Value', 'Why'])
  const mx = changes.locator('tr[data-change=mx]')
  await expect(mx).toHaveAttribute('data-kind', 'conflict')
  await expect(mx.getByText('Conflict', { exact: true })).toBeVisible()
  await expect(mx).toContainText('now: 5 mx.elsewhere.test')
  await expect(mx.getByLabel('Replace MX')).not.toBeChecked()
  const spf = changes.locator('tr[data-change=spf]')
  await expect(spf).toHaveAttribute('data-kind', 'conflict')
  await expect(spf).toContainText('include:_spf.elsewhere.test')
  await expect(spf).toContainText('ip4:203.0.114.7')
  await expect(spf).toContainText('now: v=spf1 include:_spf.elsewhere.test ~all')
  const dmarc = changes.locator('tr[data-change=dmarc]')
  await expect(dmarc).toHaveAttribute('data-kind', 'create')
  await expect(dmarc.getByText('Create', { exact: true })).toBeVisible()
  await expect(dmarc.getByLabel(/^Replace/)).toHaveCount(0)
  const host = changes.locator('tr[data-change^="a:"]')
  await expect(host).toHaveAttribute('data-kind', 'manual')
  await expect(host.getByText('By hand', { exact: true })).toBeVisible()
  await expect(host.getByLabel(/^Replace/)).toHaveCount(0)
  const apply = card(page).getByRole('button', { name: /^Apply \d+ changes?$/ })
  const before = Number((await apply.textContent())?.match(/\d+/)?.[0])
  await spf.getByLabel('Replace SPF').check()
  await mx.getByLabel('Replace MX').check()
  await expect(apply).toHaveText(`Apply ${before + 2} changes`)
  await mx.getByLabel('Replace MX').uncheck()
  await expect(apply).toHaveText(`Apply ${before + 1} changes`)
  await apply.click()
  const wait = page.getByRole('dialog', { name: 'Publishing DNS records' })
  await expect(wait).toBeVisible()
  await wait
    .getByRole('button', { name: 'Close' })
    .or(wait.getByRole('button', { name: 'Done' }))
    .click()
  // MX was not accepted: it stays what it was; the merged SPF is there
  await card(page).getByRole('button', { name: 'Preview changes' }).click()
  await expect(changes.locator('tr[data-change=mx]')).toHaveAttribute('data-kind', 'conflict')
  await expect(changes.locator('tr[data-change=spf]')).toHaveAttribute('data-kind', 'unchanged')
  await expect(changes.locator('tr[data-change=dmarc]')).toHaveAttribute('data-kind', 'unchanged')
})

test('AD-DNS-014: with nothing to write the button reads "Nothing to apply" and is disabled', async ({
  page,
  operator,
  suite,
}) => {
  const domain = await route53Domain(suite, operator)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await saveKeys(page)
  await card(page).getByRole('button', { name: 'Preview changes' }).click()
  await card(page)
    .getByRole('button', { name: /^Apply \d+ changes?$/ })
    .click()
  const wait = page.getByRole('dialog', { name: 'Publishing DNS records' })
  await expect(wait).toContainText('Every record is published and visible')
  await wait.getByRole('button', { name: 'Done' }).click()
  await card(page).getByRole('button', { name: 'Preview changes' }).click()
  await expect(card(page).getByRole('button', { name: 'Nothing to apply' })).toBeDisabled()
})

test('AD-DNS-017: Escape closes the publishing dialog like Close; the DNS check follows', async ({
  page,
  operator,
  suite,
}) => {
  const domain = await route53Domain(suite, operator)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await saveKeys(page)
  await card(page).getByRole('button', { name: 'Preview changes' }).click()
  await card(page)
    .getByRole('button', { name: /^Apply \d+ changes?$/ })
    .click()
  const wait = page.getByRole('dialog', { name: 'Publishing DNS records' })
  await expect(wait).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(wait).toBeHidden()
  await expect(page.getByRole('table', { name: 'DNS check' })).toBeVisible()
  await expect(page.getByRole('table', { name: 'DNS check' }).locator('[data-check=mx]')).toHaveAttribute(
    'data-status',
    'ok',
  )
})

test('AD-DNS-018: a tenant admin publishes its own domain: credentials, preview, apply, and the check passes', async ({
  browser,
  operator,
  suite,
}) => {
  await operator.onboard.generateDkim(TENANT.domain, 'ed25519-sha256').catch(() => undefined)
  await route53Domain(suite, operator, { name: TENANT.domain })
  const context = await browser.newContext({ baseURL: suite.url })
  const page = await context.newPage()
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await page.goto(`/admin/#/domains/${TENANT.domain}/dns`)
  await expect(card(page)).toContainText(`Your DNS is hosted at Amazon Route 53 (zone ${TENANT.domain})`)
  await saveKeys(page)
  await card(page).getByRole('button', { name: 'Preview changes' }).click()
  await card(page)
    .getByRole('button', { name: /^Apply \d+ changes?$/ })
    .click()
  const wait = page.getByRole('dialog', { name: 'Publishing DNS records' })
  await expect(wait).toContainText('Every record is published and visible')
  await wait.getByRole('button', { name: 'Done' }).click()
  const check = page.getByRole('table', { name: 'DNS check' })
  await expect(check.locator('[data-check=mx]')).toHaveAttribute('data-status', 'ok')
  await expect(check.locator('[data-check=spf]')).toHaveAttribute('data-status', 'ok')
  await context.close()
})
