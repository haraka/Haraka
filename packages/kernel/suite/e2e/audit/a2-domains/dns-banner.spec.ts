import type { Page } from '@playwright/test'
import { clearZone, expect, OPERATOR, publish, signIn, test, unique, zoneRecords } from './fixtures.ts'

test.describe.configure({ mode: 'serial' })
test.use({ auditOptions: { ipv4: ['203.0.114.7'] }, seedTenants: false })

const PTR = { name: '7.114.0.203.in-addr.arpa', type: 'PTR', value: 'mail.admin.test' }
const banner = (page: Page) => page.getByRole('complementary', { name: 'DNS status' })

test.beforeEach(async ({ page, suite }) => {
  await clearZone(suite)
  await signIn(page, OPERATOR.username, OPERATOR.password)
})

/** A domain whose latest check fails every required record; deleted with `finally`. */
async function failing(operator: import('./fixtures.ts').Api, prefix: string): Promise<string> {
  const domain = `${unique(prefix)}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await operator.onboard.doctor(domain)
  return domain
}

test('AD-DNS-006: one failing domain: a red banner with a link to publish and an item per failing required check', async ({
  page,
  operator,
}) => {
  const domain = await failing(operator, 'one')
  try {
    const report = await operator.onboard.doctor(domain)
    const red = report.checks.filter((c) => c.required && ['missing', 'wrong', 'error'].includes(c.status))
    await page.reload()
    await expect(banner(page)).toHaveClass(/dns-banner-error/)
    await expect(banner(page)).toContainText('DNS problems on 1 domain: mail may bounce, be rejected or land in spam.')
    const publishLink = banner(page).getByRole('link', { name: 'Publish the records' })
    await expect(publishLink).toHaveAttribute('href', `#/domains/${domain}/publish`)
    await expect(banner(page).locator('li')).toHaveCount(red.length)
    await expect(banner(page).locator('li[data-severity=error]')).toHaveCount(red.length)
    await publishLink.click()
    await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/publish$`))
    await expect(page.getByRole('region', { name: 'Publish DNS records' })).toBeVisible()
  } finally {
    await operator.directory.deleteDomain(domain)
  }
})

test('AD-DNS-006: only advice left: an amber banner naming the domain, still with the way to publish', async ({
  page,
  operator,
  suite,
}) => {
  const domain = await failing(operator, 'adv')
  try {
    await publish(suite, [...zoneRecords(domain), ...(await operator.onboard.records(domain)), PTR])
    const report = await operator.onboard.doctor(domain)
    expect(report.ok).toBe(true)
    const advice = report.checks.filter((c) => c.status !== 'ok')
    expect(advice.length).toBeGreaterThan(0)
    await page.reload()
    await expect(banner(page)).toHaveClass(/dns-banner-warn/)
    await expect(banner(page)).toContainText('DNS advice for 1 domain.')
    await expect(banner(page).locator('li')).toHaveCount(advice.length)
    await expect(banner(page).locator('li[data-severity=warn]')).toHaveCount(advice.length)
    await expect(banner(page).locator('li[data-severity=error]')).toHaveCount(0)
    await expect(banner(page).getByRole('link', { name: 'Publish the records' })).toBeVisible()
    await expect(page.getByRole('img', { name: /with DNS problems/ })).toHaveCount(0)
  } finally {
    await operator.directory.deleteDomain(domain)
  }
})

test('AD-DNS-006: two failing domains: no publish link, six items, then "N more" linking to the domain list', async ({
  page,
  operator,
}) => {
  const a = await failing(operator, 'two')
  const b = await failing(operator, 'tre')
  try {
    let total = 0
    for (const d of [a, b])
      total += (await operator.onboard.doctor(d)).checks.filter(
        (c) => c.required && ['missing', 'wrong', 'error'].includes(c.status),
      ).length
    expect(total).toBeGreaterThan(6)
    await page.reload()
    await expect(banner(page)).toContainText('DNS problems on 2 domains')
    await expect(banner(page).getByRole('link', { name: 'Publish the records' })).toHaveCount(0)
    await expect(banner(page).locator('li')).toHaveCount(6)
    await expect(banner(page)).toContainText(`${total - 6} more: see the domain list`)
    await banner(page).getByRole('link', { name: 'see the domain list' }).click()
    await expect(page).toHaveURL(/#\/domains$/)
  } finally {
    await operator.directory.deleteDomain(a)
    await operator.directory.deleteDomain(b)
  }
})

test('AD-DNS-006: a banner item links to the failing check of its domain', async ({ page, operator }) => {
  const domain = await failing(operator, 'lnk')
  try {
    await page.reload()
    await banner(page).locator(`li[data-domain="${domain}"][data-check="spf"]`).getByRole('link').click()
    await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/dns/spf$`))
    await expect(page.getByRole('table', { name: 'DNS check' }).locator('tr[data-check=spf]')).toHaveClass(/highlight/)
  } finally {
    await operator.directory.deleteDomain(domain)
  }
})
