import { expect, type Page, test } from '@playwright/test'
import { ApiClient } from '../../src/admin-ui/api.ts'
import { AuthClient } from '../../src/admin-ui/auth.ts'
import { DirectoryApi } from '../../src/admin-ui/directory.ts'
import { OnboardApi } from '../../src/admin-ui/onboard.ts'
import { cookieFetch } from '../../test/admin-ui/support/http.ts'
import { ROUTE53_KEY } from '../../test/admin-ui/support/server.ts'
import { OPERATOR, publish, signIn, TENANT, TENANT_ADMIN, unique, url, watchErrors } from './support.ts'

const OTHER = { id: 'globex', name: 'Globex', domain: 'globex.test' }
const OTHER_ADMIN = { username: 'boss@globex.test', password: 'globex-password' }

async function operator() {
  const f = cookieFetch(url())
  const auth = new AuthClient(`${url()}/auth`, f)
  await auth.login(OPERATOR)
  const api = new ApiClient({ base: `${url()}/api/v1`, csrf: auth.csrf, fetch: f })
  return { directory: new DirectoryApi(api), onboard: new OnboardApi(api) }
}

const banner = (page: Page) => page.getByRole('complementary', { name: 'DNS status' })

test.beforeAll(async () => {
  const { directory, onboard } = await operator()
  if (!(await directory.tenants()).some((t) => t.id === OTHER.id)) {
    await directory.putTenant({ id: OTHER.id, name: OTHER.name })
    await directory.putDomain({ name: OTHER.domain, tenant: OTHER.id, kind: 'local' })
    await directory.createPrincipal({
      name: OTHER_ADMIN.username,
      emails: [OTHER_ADMIN.username],
      tenant: OTHER.id,
      roles: ['tenant-admin'],
      password: OTHER_ADMIN.password,
    })
  }
  // nothing is published for either tenant's domain: both latest reports fail
  for (const d of [TENANT.domain, OTHER.domain]) await onboard.doctor(d)
})

test('a tenant admin sees red DNS warnings for its own domains only, each linking to the check', async ({ page }) => {
  const errors = watchErrors(page)
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await expect(banner(page)).toHaveClass(/dns-banner-error/)
  await expect(banner(page)).toContainText(TENANT.domain)
  await expect(banner(page)).not.toContainText(OTHER.domain)
  await expect(banner(page)).not.toContainText('tenant acme')
  await expect(page.getByRole('img', { name: /domains? with DNS problems/ })).toBeVisible()
  await banner(page).locator(`li[data-domain="${TENANT.domain}"][data-check="mx"]`).getByRole('link').click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${TENANT.domain}/dns/mx$`))
  const row = page.getByRole('table', { name: 'DNS check' }).locator('tr[data-check="mx"]')
  await expect(row).toHaveClass(/highlight/)
  await expect(row).toHaveAttribute('aria-current', 'true')
  await expect(row).toBeInViewport()
  await expect(row).toContainText('No MX record: mail for acme.test cannot reach this server.')
  await expect(row.getByRole('button', { name: 'Copy MX fix' })).toBeVisible()
  // the other tenant's domain is not there for this admin, through the UI or the API
  const other = await page.evaluate(async (d) => {
    const statuses = await Promise.all(
      [`/api/v1/onboard/domains/${d}/report`, `/api/v1/onboard/domains/${d}/publish`].map(
        async (p) => (await fetch(p)).status,
      ),
    )
    const listed = ((await (await fetch('/api/v1/onboard/dns-status')).json()) as { domains: { domain: string }[] })
      .domains
    return { statuses, listed: listed.map((x) => x.domain) }
  }, OTHER.domain)
  expect(other).toEqual({ statuses: [404, 404], listed: [TENANT.domain] })
  expect(errors).toEqual([])
})

test('the other tenant admin sees only its domain; the operator sees both, the tenant named', async ({ page }) => {
  await signIn(page, OTHER_ADMIN.username, OTHER_ADMIN.password)
  await expect(banner(page)).toContainText(OTHER.domain)
  await expect(banner(page)).not.toContainText(TENANT.domain)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await signIn(page, OPERATOR.username, OPERATOR.password)
  for (const t of [TENANT, OTHER]) {
    const item = banner(page).locator(`li[data-domain="${t.domain}"]`).first()
    await expect(item).toContainText(`tenant ${t.id}`)
    await expect(item).toHaveAttribute('data-severity', 'error')
  }
  await expect(page.locator('[data-kpi=dns]')).toContainText('to fix')
  await page.getByRole('link', { name: 'Domains', exact: false }).first().click()
  const row = page.getByRole('row').filter({ hasText: OTHER.domain })
  await row.getByRole('link', { name: /to fix/ }).click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${OTHER.domain}/dns$`))
  await expect(page.getByRole('table', { name: 'DNS check' })).toBeVisible()
})

test('publish to Route 53: credentials, preview with a conflict, replace it, apply, and the check passes', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const domain = `${unique('pub')}.test`
  const { directory, onboard } = await operator()
  await directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await onboard.generateDkim(domain, 'ed25519-sha256')
  await publish([
    { name: domain, type: 'SOA', value: 'ns-7.awsdns-07.com hostmaster.example 1 300' },
    { name: domain, type: 'NS', value: 'ns-7.awsdns-07.com' },
  ])
  const zone = {
    id: `Z${Date.now().toString(36).toUpperCase()}`,
    name: domain,
    sets: [{ name: `${domain}.`, type: 'MX', ttl: 300, values: ['5 mx.elsewhere.test.'] }],
  }
  expect((await fetch(`${url()}/__test/route53`, { method: 'POST', body: JSON.stringify(zone) })).ok).toBe(true)

  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  const card = page.getByRole('region', { name: 'Publish DNS records' })
  await expect(card).toContainText(`Your DNS is hosted at Amazon Route 53 (zone ${domain})`)
  await card.getByText('IAM policy for these credentials').click()
  await expect(card.locator('pre')).toContainText('route53:ChangeResourceRecordSets')
  await card.getByLabel('Access key ID').fill(ROUTE53_KEY.accessKeyId)
  await card.getByLabel('Secret access key').fill('wrongSecret/butWellFormed+01')
  await card.getByLabel('Access key ID').fill('AKIAWRONGWRONGWRONG1')
  await card.getByRole('button', { name: 'Save credentials' }).click()
  await expect(card.getByRole('alert')).toContainText('Route 53 refused the credentials')
  await card.getByLabel('Access key ID').fill(ROUTE53_KEY.accessKeyId)
  await card.getByLabel('Secret access key').fill(ROUTE53_KEY.secretAccessKey)
  await card.getByRole('button', { name: 'Save credentials' }).click()
  await expect(card).toContainText('Publishing with the Route 53 access key AKIA…ITE1')
  await expect(card).not.toContainText(ROUTE53_KEY.secretAccessKey)

  await card.getByRole('button', { name: 'Preview changes' }).click()
  const changes = card.getByRole('table', { name: 'DNS changes' })
  await expect(changes.locator('tr[data-change="mx"]')).toHaveAttribute('data-kind', 'conflict')
  await expect(changes.locator('tr[data-change="mx"]')).toContainText('mx.elsewhere.test')
  await expect(changes.locator('tr[data-change="spf"]')).toHaveAttribute('data-kind', 'create')
  const apply = card.getByRole('button', { name: /^Apply \d+ changes?$/ })
  const before = Number((await apply.textContent())?.match(/\d+/)?.[0])
  await changes.getByLabel('Replace MX').check()
  await expect(apply).toHaveText(`Apply ${before + 1} changes`)
  await apply.click()
  await expect(page.getByRole('status').filter({ hasText: 'at Amazon Route 53' })).toBeVisible()
  // nothing cached here: every record is visible at once, and the wait ends with success
  const wait = page.getByRole('dialog', { name: 'Publishing DNS records' })
  await expect(wait.locator('tr[data-record="spf"]')).toHaveAttribute('data-state', 'visible')
  await expect(wait).toContainText('Every record is published and visible')
  await wait.getByRole('button', { name: 'Done' }).click()
  await expect(wait).toBeHidden()
  const check = page.getByRole('table', { name: 'DNS check' })
  await expect(check.locator('[data-check=mx]')).toHaveAttribute('data-status', 'ok')
  await expect(check.locator('[data-check=spf]')).toHaveAttribute('data-status', 'ok')
  await expect(check.locator('[data-check=dmarc]')).toHaveAttribute('data-status', 'ok')
  await card.getByRole('button', { name: 'Preview changes' }).click()
  await expect(changes.locator('tr[data-change="mx"]')).toHaveAttribute('data-kind', 'unchanged')
  expect(errors).toEqual([])
})

/** A domain at the fake Route 53 with credentials stored, and its DKIM record's name. */
async function route53Domain(prefix: string): Promise<{ domain: string; dkim: string }> {
  const domain = `${unique(prefix)}.test`
  const { directory, onboard } = await operator()
  await directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  const key = await onboard.generateDkim(domain, 'ed25519-sha256')
  // Route 53's SOA: TTL and MINIMUM 900 s, so resolvers cache "no record" for 15 minutes
  await publish([
    { name: domain, type: 'SOA', value: 'ns-7.awsdns-07.com hostmaster.example 1 900' },
    { name: domain, type: 'NS', value: 'ns-7.awsdns-07.com' },
  ])
  const zone = { id: `Z${Date.now().toString(36).toUpperCase()}`, name: domain, sets: [] }
  expect((await fetch(`${url()}/__test/route53`, { method: 'POST', body: JSON.stringify(zone) })).ok).toBe(true)
  await onboard.saveCredentials(domain, { provider: 'route53', mode: 'keys', ...ROUTE53_KEY })
  return { domain, dkim: key.record.name }
}

/** The browser's fake clock starts here and runs; the tests jump it forward. */
const T0 = Date.UTC(2026, 11, 9, 19)

/** The server's resolver keeps "no record" for these names until `release`. */
const hold = async (names: string[]) =>
  expect((await fetch(`${url()}/__test/dns/hold`, { method: 'POST', body: JSON.stringify({ names }) })).ok).toBe(true)
const release = async () => expect((await fetch(`${url()}/__test/dns/hold`, { method: 'DELETE' })).ok).toBe(true)

async function applyAll(page: Page, domain: string) {
  // sign-in lands on the dashboard; navigating before it did would be undone
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible()
  await page.goto(`/admin/#/domains/${domain}/publish`)
  const card = page.getByRole('region', { name: 'Publish DNS records' })
  await card.getByRole('button', { name: 'Preview changes' }).click()
  await card.getByRole('button', { name: /^Apply \d+ changes?$/ }).click()
  return page.getByRole('dialog', { name: 'Publishing DNS records' })
}

test('after a publish the wait shows each record published, then visible once the resolver cache expires', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const { domain, dkim } = await route53Domain('wait')
  await hold([domain, dkim])
  await page.clock.install({ time: T0 })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const wait = await applyAll(page, domain)
  const spf = wait.locator('tr[data-record="spf"]')
  await expect(spf).toHaveAttribute('data-state', 'published')
  await expect(spf.locator('.badge-pending')).toHaveCount(0)
  await expect(wait.locator(`tr[data-record^="dkim:"]`)).toHaveAttribute('data-state', 'published')
  await expect(wait.locator('tr[data-record="dmarc"]')).toHaveAttribute('data-state', 'visible')
  await expect(wait.locator('[data-elapsed]')).toHaveText(/^0:0\d$/)
  await page.clock.runFor(65_000)
  await expect(wait.locator('[data-elapsed]')).toHaveText(/^1:[01]\d$/)
  await expect(spf).toHaveAttribute('data-state', 'published')

  // five minutes without the cache expiring: which records, why, and the choice to keep waiting
  await page.clock.fastForward('04:00')
  const late = wait.getByRole('alert')
  await expect(late).toContainText('Not visible yet: MX, SPF, DKIM')
  await expect(late).toContainText('DNS caches can hold the old answer for up to 15 minutes')
  await wait.getByRole('button', { name: 'Keep waiting 5 more minutes' }).click()
  await expect(late).toBeHidden()

  await release()
  await expect(async () => {
    await page.clock.runFor(30_000)
    await expect(spf).toHaveAttribute('data-state', 'visible', { timeout: 500 })
  }).toPass()
  await expect(wait).toContainText('Every record is published and visible')
  await wait.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('table', { name: 'DNS check' }).locator('[data-check=spf]')).toHaveAttribute(
    'data-status',
    'ok',
  )
  expect(errors).toEqual([])
})

test('closing the wait after five minutes leaves the records right, with a propagation note, in the DNS check', async ({
  page,
}) => {
  const { domain, dkim } = await route53Domain('close')
  await hold([domain, dkim])
  try {
    await page.clock.install({ time: T0 })
    await signIn(page, OPERATOR.username, OPERATOR.password)
    const wait = await applyAll(page, domain)
    await expect(wait.locator('tr[data-record="spf"]')).toHaveAttribute('data-state', 'published')
    await page.clock.fastForward('05:01')
    await expect(wait.getByRole('alert')).toContainText('Not visible yet')
    await wait.getByRole('button', { name: 'Close' }).click()
    await expect(wait).toBeHidden()
    const spf = page.getByRole('table', { name: 'DNS check' }).locator('[data-check=spf]')
    await expect(spf).toHaveAttribute('data-status', 'ok')
    await expect(spf).toHaveAttribute('data-visible', 'false')
    await expect(spf.locator('[data-propagation]')).toContainText('Some resolvers still serve the old answer')
  } finally {
    await release()
  }
})

test('a record the wait showed visible stays visible when a cache answers "no record" again', async ({ page }) => {
  const { domain, dkim } = await route53Domain('stays')
  await hold([dkim])
  try {
    await page.clock.install({ time: T0 })
    await signIn(page, OPERATOR.username, OPERATOR.password)
    const wait = await applyAll(page, domain)
    const spf = wait.locator('tr[data-record="spf"]')
    await expect(spf).toHaveAttribute('data-state', 'visible')
    await expect(wait.locator('tr[data-record^="dkim:"]')).toHaveAttribute('data-state', 'published')

    // the resolver is a fleet: the next query for SPF reaches a cache that still holds "no record"
    await hold([domain])
    const polled = page.waitForResponse(
      (r) => r.url().endsWith(`/domains/${domain}/doctor`) && r.request().method() === 'GET',
    )
    await page.clock.runFor(30_000)
    await polled
    await expect(spf).toHaveAttribute('data-state', 'visible')
    const { onboard } = await operator()
    const report = await onboard.doctor(domain)
    const checked = report.checks.find((c) => c.id === 'spf')
    expect([checked?.status, checked?.visible, checked?.propagation]).toEqual(['ok', true, undefined])
  } finally {
    await release()
  }
})

test('a host without an API: its instructions link and the zone file to download', async ({ page }) => {
  const domain = `${unique('gd')}.test`
  const { directory } = await operator()
  await directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await publish([
    { name: domain, type: 'SOA', value: 'ns01.domaincontrol.com hostmaster.example 1 300' },
    { name: domain, type: 'NS', value: 'ns01.domaincontrol.com' },
  ])
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/publish`)
  const card = page.getByRole('region', { name: 'Publish DNS records' })
  await expect(card).toContainText('Your DNS is hosted at GoDaddy')
  await expect(card.getByRole('link', { name: 'GoDaddy' })).toHaveAttribute('href', /godaddy\.com/)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download zone file' }).click()
  expect((await download).suggestedFilename()).toBe(`${domain}.zone`)
})

/** The page and the DNS banner fit the viewport: nothing scrolls sideways. */
async function fitsWidth(page: Page) {
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(sideways).toBe(0)
  const box = await banner(page).boundingBox()
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0)
}

test('a failing 2048-bit DKIM check wraps its value: no sideways scrolling on desktop or phone', async ({ page }) => {
  const tenant = unique('wrap')
  const domain = `${tenant}.test`
  const admin = { username: `boss@${domain}`, password: 'wrap-password-1' }
  const { directory, onboard } = await operator()
  await directory.putTenant({ id: tenant, name: 'Wrap' })
  await directory.putDomain({ name: domain, tenant, kind: 'local' })
  await directory.createPrincipal({
    name: admin.username,
    emails: [admin.username],
    tenant,
    roles: ['tenant-admin'],
    password: admin.password,
  })
  await onboard.generateDkim(domain, 'rsa-sha256', 2048)
  const records = await onboard.records(domain)
  const dkim = records.find((r) => r.id.startsWith('dkim:')) as (typeof records)[number]
  // the DNS host cut the key at the first 255-octet string
  await publish([
    ...records.filter((r) => r !== dkim),
    { name: dkim.name, type: 'TXT', value: dkim.value.slice(0, 255) },
  ])
  expect((await onboard.doctor(domain)).checks.find((c) => c.id === dkim.id)?.status).toBe('wrong')

  await signIn(page, admin.username, admin.password)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`/admin/#/domains/${domain}/dns`)
    await expect(banner(page).locator(`li[data-check="${dkim.id}"]`)).toContainText(dkim.value)
    await expect(page.getByRole('table', { name: 'DNS check' }).locator(`tr[data-check="${dkim.id}"]`)).toContainText(
      dkim.value,
    )
    await expect(page.getByRole('table', { name: 'DNS records to publish' })).toContainText(dkim.value)
    await fitsWidth(page)
    await page.goto(`/admin/#/domains/${domain}/setup`)
    await page.getByRole('button', { name: 'Next: DNS records' }).click()
    await expect(page.getByRole('table', { name: 'DNS records to publish' })).toContainText(dkim.value)
    await fitsWidth(page)
    await page.getByRole('button', { name: 'Next: check DNS' }).click()
    await expect(page.getByRole('table', { name: 'DNS check' }).locator(`tr[data-check="${dkim.id}"]`)).toContainText(
      dkim.value,
    )
    await fitsWidth(page)
  }
})
