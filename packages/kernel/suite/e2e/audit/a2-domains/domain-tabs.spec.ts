import type { Locator, Page } from '@playwright/test'
import { apiAs, expect, OPERATOR, signIn, test, TENANT, TENANT_ADMIN, unique } from './fixtures.ts'
import { startAuditSuite } from './support/suite.ts'

const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })
const card = (within: Page | Locator, name: string) => within.getByRole('region', { name, exact: true })
const OVERVIEW = ['Tenant', 'Mail handling', 'Catch-all', 'Subaddresses', 'Language']
const DNS = ['DNS check', 'DKIM keys', 'Publish DNS records', 'DNS records']

test.beforeEach(async ({ page }) => signIn(page, OPERATOR.username, OPERATOR.password))

test('AD-DOM-040: a local domain page has the tabs Overview, DNS and DMARC, each with its own cards and address', async ({
  page,
  operator,
}) => {
  const domain = `${unique('tabs')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await page.goto(`/admin/#/domains/${domain}`)
  const list = page.getByRole('tablist', { name: 'Domain sections' })
  await expect(list.getByRole('tab')).toHaveText(['Overview', 'DNS', 'DMARC'])
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true')
  await expect(tab(page, 'DNS')).toHaveAttribute('href', `#/domains/${domain}/dns`)
  const panel = page.getByRole('tabpanel')
  for (const name of OVERVIEW) await expect(card(panel, name)).toBeVisible()
  for (const name of [...DNS, 'DMARC reports']) await expect(card(panel, name)).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Setup wizard' })).toBeVisible()

  await tab(page, 'DNS').click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/dns$`))
  await expect(tab(page, 'DNS')).toHaveAttribute('aria-selected', 'true')
  for (const name of DNS) await expect(card(panel, name)).toBeVisible()
  for (const name of OVERVIEW) await expect(card(panel, name)).toHaveCount(0)
  await expect(panel).not.toContainText('404')

  await tab(page, 'DMARC').click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/dmarc$`))
  await expect(tab(page, 'DMARC')).toHaveAttribute('aria-selected', 'true')
  await expect(card(panel, 'DMARC reports').getByLabel('Process DMARC reports')).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: domain })).toBeVisible()

  await page.goBack()
  await expect(tab(page, 'DNS')).toHaveAttribute('aria-selected', 'true')
  await page.goBack()
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true')
  await expect(card(panel, 'Tenant')).toBeVisible()
})

test('AD-DOM-041: the tabs are reached and moved with the keyboard, and the focus stays on the tab', async ({
  page,
  operator,
}) => {
  const domain = `${unique('keys')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await page.goto(`/admin/#/domains/${domain}`)
  await expect(tab(page, 'Overview')).toHaveAttribute('tabindex', '0')
  await expect(tab(page, 'DNS')).toHaveAttribute('tabindex', '-1')
  await tab(page, 'Overview').focus()
  await page.keyboard.press('ArrowRight')
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/dns$`))
  await expect(tab(page, 'DNS')).toBeFocused()
  await page.keyboard.press('End')
  await expect(tab(page, 'DMARC')).toBeFocused()
  await expect(tab(page, 'DMARC')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowRight')
  await expect(tab(page, 'Overview')).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(tab(page, 'DMARC')).toBeFocused()
  await page.keyboard.press('Home')
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true')
})

test('AD-DOM-042: the older addresses land on the right tab and card: publish, dns with a check, dmarc-setting, a report', async ({
  page,
  operator,
}) => {
  const domain = `${unique('old')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await operator.onboard.doctor(domain)
  await page.setViewportSize({ width: 1300, height: 700 })
  await page.goto(`/admin/#/domains/${domain}/publish`)
  await expect(tab(page, 'DNS')).toHaveAttribute('aria-selected', 'true')
  await expect(card(page, 'Publish DNS records')).toBeVisible()
  await expect
    .poll(async () => (await card(page, 'Publish DNS records').boundingBox())?.y ?? 9999, {
      message: 'the Publish card is at the top',
    })
    .toBeLessThan(400)

  await page.goto(`/admin/#/domains/${domain}/dns/spf`)
  await expect(tab(page, 'DNS')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('table', { name: 'DNS check' }).locator('[data-check=spf]')).toBeVisible()

  await page.goto(`/admin/#/domains/${domain}/dmarc-setting`)
  await expect(tab(page, 'DMARC')).toHaveAttribute('aria-selected', 'true')
  await expect(card(page, 'DMARC reports').getByLabel('Process DMARC reports')).toBeVisible()

  await page.goto(`/admin/#/domains/${domain}/dmarc/nothing`)
  await expect(tab(page, 'DMARC')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('This report is not stored.')).toBeVisible()
  await page.getByRole('link', { name: 'Back to the reports' }).click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/dmarc$`))
  await expect(card(page, 'DMARC reports').getByLabel('Process DMARC reports')).toBeVisible()
})

test('AD-DOM-043: a relay domain has no DMARC tab, and its dmarc address opens the overview', async ({
  page,
  operator,
}) => {
  const domain = `${unique('relay')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'relay' })
  await page.goto(`/admin/#/domains/${domain}/dmarc`)
  await expect(page.getByRole('tablist', { name: 'Domain sections' }).getByRole('tab')).toHaveText(['Overview', 'DNS'])
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true')
  await expect(card(page, 'Mail handling')).toBeVisible()
})

test('AD-DOM-044: a tenant admin sees the overview cards it had, and the DNS tab', async ({ browser, suite }) => {
  const context = await browser.newContext({ baseURL: suite.url, locale: 'en-US' })
  try {
    const page = await context.newPage()
    await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await page.goto(`/admin/#/domains/${TENANT.domain}`)
    await expect(card(page, 'Catch-all')).toBeVisible()
    await expect(card(page, 'Tenant')).toHaveCount(0)
    await expect(card(page, 'Mail handling')).toHaveCount(0)
    await tab(page, 'DNS').click()
    await expect(card(page, 'DNS check')).toBeVisible()
  } finally {
    await context.close()
  }
})

test.describe('a server without the onboard service', () => {
  test('AD-DOM-045: the DNS tab says so once, shows no 404, and the wizard is not offered', async ({ browser }) => {
    const bare = await startAuditSuite({ onboard: false, label: 'no-onboard' })
    const context = await browser.newContext({
      baseURL: bare.url,
      locale: 'en-US',
      viewport: { width: 1300, height: 900 },
    })
    try {
      const page = await context.newPage()
      const operator = await apiAs(bare.url, OPERATOR)
      const domain = `${unique('bare')}.test`
      await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
      await signIn(page, OPERATOR.username, OPERATOR.password)

      await page.goto(`/admin/#/domains/${domain}`)
      await expect(card(page, 'Tenant')).toBeVisible()
      await expect(page.getByRole('link', { name: 'Setup wizard' })).toHaveCount(0)

      await tab(page, 'DNS').click()
      const missing = card(page, 'The onboard service isn’t running on this server')
      await expect(missing).toContainText('DNS records are not managed here')
      await expect(page.getByRole('tabpanel').getByRole('region')).toHaveCount(1)
      await expect(page.locator('#main')).not.toContainText('404')
      await expect(page.getByRole('link', { name: 'Setup wizard' })).toHaveCount(0)

      await page.goto(`/admin/#/domains/${domain}/publish`)
      await expect(missing).toBeVisible()
      await page.goto(`/admin/#/domains/${domain}/setup`)
      await expect(page.getByRole('heading', { level: 1, name: `Set up ${domain}` })).toBeVisible()
      await expect(missing).toBeVisible()
      await expect(page.locator('#main')).not.toContainText('404')

      await page.goto('/admin/#/domains')
      await expect(page.getByRole('link', { name: domain, exact: true })).toBeVisible()
      await expect(page.getByRole('link', { name: 'Setup', exact: true })).toHaveCount(0)

      await page.goto(`/admin/#/domains/${domain}/dmarc`)
      await expect(card(page, 'DMARC reports').getByLabel('Process DMARC reports')).toBeVisible()
    } finally {
      await context.close()
      await bare.close()
    }
  })

  test('AD-DOM-046: a domain is added without the onboard steps and lands on its page', async ({ browser }) => {
    const bare = await startAuditSuite({ onboard: false, label: 'no-onboard' })
    const context = await browser.newContext({
      baseURL: bare.url,
      locale: 'en-US',
      viewport: { width: 1300, height: 900 },
    })
    try {
      const page = await context.newPage()
      await signIn(page, OPERATOR.username, OPERATOR.password)
      const domain = `${unique('added')}.test`
      await page.goto('/admin/#/domains/new')
      await page.getByLabel('Domain name').fill(domain)
      await page.getByRole('button', { name: 'Create domain' }).click()
      await expect(page).toHaveURL(new RegExp(`#/domains/${domain}$`))
      await expect(page.getByRole('heading', { level: 1, name: domain })).toBeVisible()
      await expect(page.locator('#main')).not.toContainText('404')
    } finally {
      await context.close()
      await bare.close()
    }
  })
})
