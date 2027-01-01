import {
  clearZone,
  domainRow,
  expect,
  nav,
  OPERATOR,
  publish,
  signIn,
  TENANT,
  TENANT_ADMIN,
  test,
  unique,
  zoneRecords,
} from './fixtures.ts'
import { davRedirects, healthyHttps } from './support/onboard-service.ts'

test.use({ auditOptions: { ipv4: ['203.0.114.7'] } })

const SERVER_PTR = { name: '7.114.0.203.in-addr.arpa', type: 'PTR', value: 'mail.admin.test' }

test.beforeEach(async ({ page, suite }) => {
  await clearZone(suite)
  await signIn(page, OPERATOR.username, OPERATOR.password)
})

test('AD-DOM-001: the list shows name, kind (local, relay, alias of X), tenant and the DNS column for local domains only', async ({
  page,
  operator,
}) => {
  const relay = `${unique('rel')}.test`
  const alias = `${unique('als')}.test`
  await operator.directory.putDomain({ name: relay, tenant: null, kind: 'relay' })
  await operator.directory.putDomain({ name: alias, tenant: null, kind: 'alias', aliasOf: TENANT.domain })
  await nav(page).getByRole('link', { name: 'Domains' }).click()
  const table = page.getByRole('table', { name: 'Domains' })
  await expect(table.getByRole('columnheader')).toHaveText(['Domain', 'Kind', 'Tenant', 'DNS', 'Actions'])
  const acme = table.getByRole('row').filter({ hasText: TENANT.domain }).first()
  await expect(acme.getByRole('link', { name: TENANT.domain })).toHaveAttribute('href', `#/domains/${TENANT.domain}`)
  await expect(acme.getByRole('cell').nth(0)).toHaveText('local')
  await expect(acme.getByRole('cell').nth(1)).toHaveText(TENANT.id)
  const relayRow = table.getByRole('row').filter({ hasText: relay })
  await expect(relayRow.getByRole('cell').nth(0)).toHaveText('relay')
  await expect(relayRow.getByRole('cell').nth(1)).toHaveText('—')
  await expect(relayRow.getByRole('cell').nth(2)).toHaveText('—')
  const aliasRow = table.getByRole('row').filter({ hasText: alias })
  await expect(aliasRow.getByRole('cell').nth(0)).toHaveText(`alias of ${TENANT.domain}`)
  await expect(aliasRow.getByRole('cell').nth(2)).toHaveText('—')
})

test('AD-DOM-002: the DNS badge reads not checked yet, N to fix, advice and OK as the domain is published', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('badge')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  const row = () => page.getByRole('table', { name: 'Domains' }).getByRole('row').filter({ hasText: domain })
  const show = async () => {
    await page.goto('/admin/#/domains')
    await page.reload()
    await expect(row()).toBeVisible()
  }
  await show()
  await expect(row()).toContainText('not checked yet')

  // nothing published: the required records fail, the badge counts them and links to the check
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const failing = (await operator.onboard.doctor(domain)).checks.filter(
    (c) => c.required && ['missing', 'wrong', 'error'].includes(c.status),
  ).length
  expect(failing).toBeGreaterThan(0)
  await show()
  const fix = row().getByRole('link', { name: `${failing} to fix` })
  await expect(fix).toHaveAttribute('href', `#/domains/${domain}/dns`)
  await fix.click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/dns$`))

  // the required records are there; the optional HTTPS checks still fail: advice
  const records = await operator.onboard.records(domain)
  await publish(suite, [...zoneRecords(domain), ...records, SERVER_PTR])
  expect((await operator.onboard.doctor(domain)).ok).toBe(true)
  await show()
  await expect(row().getByRole('link', { name: 'advice' })).toBeVisible()

  // every check ok
  healthyHttps().add(domain)
  davRedirects(true)
  const report = await operator.onboard.doctor(domain)
  expect(report.checks.filter((c) => c.status !== 'ok')).toEqual([])
  await show()
  await expect(row().getByRole('link', { name: 'OK', exact: true })).toBeVisible()
})

test('AD-DOM-003: Add domain opens the wizard for an operator and is absent for a tenant admin', async ({
  page,
  browser,
}) => {
  await page.goto('/admin/#/domains')
  await page.getByRole('link', { name: 'Add domain' }).click()
  await expect(page).toHaveURL(/#\/domains\/new$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Add a domain' })).toBeVisible()
  const tenant = await browser.newContext({ baseURL: page.url().split('/admin')[0] ?? '' })
  const other = await tenant.newPage()
  await signIn(other, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await other.goto('/admin/#/domains')
  await expect(other.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  await expect(other.getByRole('link', { name: 'Add domain' })).toHaveCount(0)
  await tenant.close()
})

test("AD-DOM-004: a row's Setup button opens the wizard at the DKIM step", async ({ page }) => {
  await page.goto('/admin/#/domains')
  await domainRow(page, TENANT.domain).getByRole('link', { name: 'Setup' }).click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${TENANT.domain}/setup$`))
  await expect(page.getByRole('list', { name: 'Setup steps' }).locator('[aria-current=step]')).toHaveText('DKIM key')
})

test('AD-DOM-005: Delete asks, Cancel keeps, Confirm removes the domain and its role aliases; a domain in use is refused', async ({
  page,
  operator,
}) => {
  const gone = `${unique('del')}.test`
  const used = `${unique('use')}.test`
  for (const d of [gone, used]) await operator.directory.putDomain({ name: d, tenant: null, kind: 'local' })
  await operator.directory.createPrincipal({ name: `u@${used}`, emails: [`u@${used}`], password: 'user-password-1' })
  expect((await operator.directory.aliases(gone)).map((a) => a.address)).toEqual(
    expect.arrayContaining([`postmaster@${gone}`, `abuse@${gone}`]),
  )
  await page.goto('/admin/#/domains')
  const table = page.getByRole('table', { name: 'Domains' })
  const row = (d: string) => table.getByRole('row').filter({ hasText: d })
  await row(gone).getByRole('button', { name: 'Delete' }).click()
  await expect(row(gone)).toContainText(`Delete ${gone}?`)
  await row(gone).getByRole('button', { name: 'Cancel' }).click()
  await expect(row(gone).getByRole('button', { name: 'Delete' })).toBeVisible()
  await row(gone).getByRole('button', { name: 'Delete' }).click()
  await row(gone).getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Deleted ${gone}` })).toBeVisible()
  await expect(table).not.toContainText(gone)
  expect(await operator.directory.aliases(gone)).toEqual([])
  await expect.poll(async () => (await operator.directory.domains()).some((d) => d.name === gone)).toBe(false)

  await row(used).getByRole('button', { name: 'Delete' }).click()
  await row(used).getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('alert')).toContainText('still in use')
  await expect(table).toContainText(used)
  expect((await operator.directory.domains()).some((d) => d.name === used)).toBe(true)
})

test('AD-DOM-005: deleting a failing domain clears its DNS banner item', async ({ page, operator }) => {
  const domain = `${unique('ban')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.doctor(domain)
  await page.goto('/admin/#/domains')
  await page.reload()
  const banner = page.getByRole('complementary', { name: 'DNS status' })
  await expect(banner.locator(`li[data-domain="${domain}"]`).first()).toBeVisible()
  const row = page.getByRole('table', { name: 'Domains' }).getByRole('row').filter({ hasText: domain })
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(banner.locator(`li[data-domain="${domain}"]`)).toHaveCount(0)
})

test('AD-DOM-006: a tenant admin sees its own domains, no Add/Setup/Delete, no Blocklists card, and no DKIM actions', async ({
  browser,
  page,
  operator,
}) => {
  const foreign = `${unique('foreign')}.test`
  await operator.directory.putDomain({ name: foreign, tenant: null, kind: 'local' })
  const context = await browser.newContext({ baseURL: page.url().split('/admin')[0] ?? '' })
  const tenant = await context.newPage()
  await signIn(tenant, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await tenant.goto('/admin/#/domains')
  const table = tenant.getByRole('table', { name: 'Domains' })
  await expect(table).toContainText(TENANT.domain)
  await expect(table).not.toContainText(foreign)
  await expect(table.getByRole('button')).toHaveCount(0)
  await expect(table.getByRole('link', { name: 'Setup' })).toHaveCount(0)
  await expect(tenant.getByRole('link', { name: 'Add domain' })).toHaveCount(0)
  await expect(tenant.getByRole('region', { name: 'Blocklists' })).toHaveCount(0)
  await table.getByRole('link', { name: TENANT.domain }).click()
  await tenant.getByRole('tab', { name: 'DNS', exact: true }).click()
  await expect(tenant.getByRole('table', { name: 'DNS records to publish' })).toBeVisible()
  await expect(tenant.getByRole('link', { name: 'Setup wizard' })).toHaveCount(0)
  await context.close()
})

test('AD-DOM-024: the Add domain form offers the kind, a local domain by default, and its page has the catch-all', async ({
  page,
  operator,
}) => {
  const domain = `${unique('nocatch')}.test`
  await page.goto('/admin/#/domains/new')
  const form = page.locator('form')
  await expect(form.getByRole('textbox')).toHaveCount(1)
  await expect(form.getByRole('combobox')).toHaveCount(2)
  await expect(form.getByLabel('Tenant')).toBeVisible()
  await expect(form.getByLabel('Kind')).toHaveValue('local')
  await expect(form.getByLabel('Alias of')).toHaveCount(0)
  await page.getByLabel('Domain name').fill(domain)
  await page.getByRole('button', { name: 'Create domain' }).click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/setup$`))
  expect((await operator.directory.domain(domain)).kind).toBe('local')
  await page.goto(`/admin/#/domains/${domain}`)
  await expect(page.getByRole('heading', { level: 1, name: domain })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Mail handling' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Catch-all' }).getByLabel(/catch-?all account/i)).toHaveValue('')
})
