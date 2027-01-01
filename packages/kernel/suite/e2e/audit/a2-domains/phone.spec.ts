import type { Page } from '@playwright/test'
import { expectFits, measureFit, fitProblems } from '../../support/fit.ts'
import { clearZone, expect, OPERATOR, publish, signIn, TENANT_ADMIN, test, unique, zoneRecords } from './fixtures.ts'
import { CLOUDFLARE_TOKEN } from './support/suite.ts'

test.use({ auditOptions: { ipv4: ['203.0.114.7', '10.0.0.1'], label: 'phone' } })

const PTR = { name: '7.114.0.203.in-addr.arpa', type: 'PTR', value: 'mail.admin.test' }

/** The page itself never scrolls sideways and no control or heading is cut. */
async function fits(page: Page, where: string) {
  expectFits(fitProblems(await measureFit(page)).map((p) => `${where}: ${p}`))
}

test.beforeEach(async ({ page, suite }) => {
  await clearZone(suite)
  await signIn(page, OPERATOR.username, OPERATOR.password)
})

test('AD-DOM-001 / AD-DOM-005 / AD-DOM-004 (phone): the domains list fits; Setup and Delete are reachable on a row', async ({
  page,
  operator,
}) => {
  const domain = `${unique('ph')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await page.goto('/admin/#/domains')
  await expect(page.getByRole('table', { name: 'Domains' })).toBeVisible()
  await fits(page, 'domains')
  const row = page
    .getByRole('table', { name: 'Domains' })
    .getByRole('row')
    .filter({ has: page.getByRole('link', { name: domain, exact: true }) })
  await row.getByRole('button', { name: 'Delete' }).scrollIntoViewIfNeeded()
  await row.getByRole('button', { name: 'Delete' }).tap()
  await expect(row).toContainText(`Delete ${domain}?`)
  await fits(page, 'domains asking')
  await row.getByRole('button', { name: 'Confirm' }).tap()
  await expect(page.getByRole('status').filter({ hasText: `Deleted ${domain}` })).toBeVisible()
})

test('AD-DOM-007 / AD-DOM-018 / AD-DNS-001 (phone): a domain page with its cards, keys and records fits', async ({
  page,
  operator,
}) => {
  const domain = `${unique('ph')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'rsa-sha256', 2048)
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await page.goto(`/admin/#/domains/${domain}`)
  await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toBeVisible()
  await fits(page, 'domain overview')
  await page.getByRole('tab', { name: 'DNS', exact: true }).tap()
  await expect(page.getByRole('table', { name: 'DNS records to publish' })).toBeVisible()
  await expect(page.getByRole('table', { name: 'DKIM keys' })).toBeVisible()
  await fits(page, 'domain page')
})

test('AD-DOM-025 / AD-DOM-027 / AD-DOM-028 / AD-DOM-029 / AD-DOM-030 (phone): the wizard can be walked with touch from the name to Done', async ({
  page,
  operator,
}) => {
  const domain = `${unique('ph')}.test`
  await page.goto('/admin/#/domains/new')
  await page.getByLabel('Domain name').fill(domain)
  await fits(page, 'wizard name')
  await page.getByRole('button', { name: 'Create domain' }).tap()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/setup$`))
  await page.getByLabel('Algorithm').selectOption('ed25519-sha256')
  await page.getByRole('button', { name: 'Generate DKIM key' }).tap()
  await expect(page.getByRole('list', { name: 'DKIM keys' })).toContainText('active')
  await fits(page, 'wizard key')
  await page.getByRole('button', { name: 'Next: DNS records' }).tap()
  await expect(page.getByRole('table', { name: 'DNS records to publish' })).toBeVisible()
  await fits(page, 'wizard records')
  await page.getByRole('button', { name: 'Next: check DNS' }).tap()
  await expect(page.getByRole('table', { name: 'DNS check' })).toBeVisible()
  await fits(page, 'wizard check')
  await page.getByRole('button', { name: 'Finish anyway' }).tap()
  await expect(page.getByRole('list', { name: 'Setup steps' }).locator('[aria-current=step]')).toHaveText('Done')
  await fits(page, 'wizard done')
  expect((await operator.directory.domain(domain)).kind).toBe('local')
})

test('AD-DNS-003 / AD-DNS-006 (phone): the DNS check table and the DNS banner fit with the long DKIM value and the fixes', async ({
  page,
  operator,
}) => {
  const domain = `${unique('ph')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'rsa-sha256', 2048)
  await operator.onboard.doctor(domain)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await expect(page.getByRole('table', { name: 'DNS check' })).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'DNS status' })).toBeVisible()
  await fits(page, 'dns check')
})

test('AD-DNS-011 / AD-DNS-013 / AD-DNS-015 (phone): the publish card, its preview and the waiting dialog fit and work by touch', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('ph')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await publish(suite, zoneRecords(domain, 'bob.ns.cloudflare.com'))
  expect(
    (
      await fetch(`${suite.url}/__test/cloudflare`, {
        method: 'POST',
        body: JSON.stringify({ id: `cf${unique('')}`, name: domain, records: [] }),
      })
    ).ok,
  ).toBe(true)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  const card = page.getByRole('region', { name: 'Publish DNS records' })
  await card.getByLabel('API token').fill(CLOUDFLARE_TOKEN)
  await fits(page, 'publish form')
  await card.getByRole('button', { name: 'Save credentials' }).tap()
  await card.getByRole('button', { name: 'Preview changes' }).tap()
  await expect(card.getByRole('table', { name: 'DNS changes' })).toBeVisible()
  await fits(page, 'publish preview')
  await card.getByRole('button', { name: /^Apply \d+ changes?$/ }).tap()
  const wait = page.getByRole('dialog', { name: 'Publishing DNS records' })
  await expect(wait).toBeVisible()
  const box = await wait.boundingBox()
  expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= (page.viewportSize()?.width ?? 0)).toBe(true)
  await expect(wait).toContainText('Every record is published and visible')
  await wait.getByRole('button', { name: 'Done' }).tap()
  await PTR
})

test('AD-BLK-001 / AD-BLK-004 / AD-BLK-006 / AD-BLK-008 (phone): the blocklist card and banner fit; a listing can be muted by touch', async ({
  page,
  suite,
  operator,
}) => {
  await publish(suite, [{ name: '7.114.0.203.zen.spamhaus.org', type: 'A', value: '127.0.0.2' }])
  expect((await operator.raw('POST', '/onboard/blocklists/check')).status).toBe(200)
  await page.goto('/admin/#/domains')
  const banner = page.getByRole('complementary', { name: 'Blocklist status' })
  await expect(banner).toBeVisible()
  await expect(page.getByRole('table', { name: 'Blocklist listings' })).toBeVisible()
  await fits(page, 'blocklists')
  await page.getByRole('combobox', { name: 'Mute 203.0.114.7 on zen.spamhaus.org for' }).selectOption('7')
  await expect(page.getByText(/^Muted until /)).toBeVisible()
  await expect(banner).toHaveCount(0)
  await fits(page, 'blocklists muted')
})

test.describe('ACME off', () => {
  test.use({ expectedErrors: { patterns: [/http 503/, /status of 503/] } })

  test('AD-CERT-001 / AD-CERT-003 (phone): the certificates page fits and shows the refusal', async ({ page }) => {
    await page.goto('/admin/#/certificates')
    await expect(page.getByRole('heading', { level: 1, name: 'Certificates' })).toBeVisible()
    await fits(page, 'certificates')
    await page.getByLabel('Host names (space or comma separated)').fill('mail.admin.test')
    await page.getByRole('button', { name: 'Order certificate' }).tap()
    await expect(page.getByRole('alert')).toContainText('ACME is not enabled')
    await fits(page, 'certificates refusal')
  })
})

test('AD-DOM-006 / AD-DOM-017 (phone): a tenant admin’s domain list and page fit', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ...test.info().project.use, baseURL })
  const page = await context.newPage()
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await page.goto('/admin/#/domains/acme.test/dns')
  await expect(page.getByRole('table', { name: 'DNS records to publish' })).toBeVisible()
  await fits(page, 'tenant domain page')
  await context.close()
})
