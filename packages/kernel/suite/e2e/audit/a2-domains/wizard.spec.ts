import {
  evidence,
  expect,
  GLOBEX,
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

const SERVER_PTR = { name: '7.114.0.203.in-addr.arpa', type: 'PTR', value: 'mail.admin.test' }
const steps = (page: import('@playwright/test').Page) => page.getByRole('list', { name: 'Setup steps' })
const current = (page: import('@playwright/test').Page) => steps(page).locator('[aria-current=step]')

test('AD-DOM-025 / AD-DOM-026 / AD-DOM-031: step 1 names the domain and its tenant; bad names are refused; the progress list follows the steps', async ({
  page,
  operator,
}) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/domains/new')
  await expect(page.getByRole('heading', { level: 1, name: 'Add a domain' })).toBeVisible()
  await expect(steps(page).getByRole('listitem')).toHaveText(['Domain', 'DKIM key', 'DNS records', 'DNS check', 'Done'])
  await expect(current(page)).toHaveText('Domain')

  // AD-DOM-026: None and every tenant, "Name (id)"
  const tenant = page.getByLabel('Tenant')
  await expect(tenant.locator('option')).toHaveText([
    'None',
    `${TENANT.name} (${TENANT.id})`,
    `${GLOBEX.name} (${GLOBEX.id})`,
  ])

  // AD-DOM-025: an empty name is stopped by the browser's own check, a bad one by the page
  await page.getByRole('button', { name: 'Create domain' }).click()
  await expect(page).toHaveURL(/#\/domains\/new$/)
  await expect(page.getByLabel('Domain name')).toHaveJSProperty('validity.valueMissing', true)
  await page.getByLabel('Domain name').fill('not a domain')
  await page.getByRole('button', { name: 'Create domain' }).click()
  await expect(page.getByRole('alert')).toContainText('not a domain is not a valid domain name.')
  await expect(page).toHaveURL(/#\/domains\/new$/)

  const domain = `${unique('wiz')}.test`
  await page.getByLabel('Domain name').fill(domain)
  await tenant.selectOption(TENANT.id)
  await page.getByRole('button', { name: 'Create domain' }).click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/setup$`))
  await expect(page.getByRole('status').filter({ hasText: `Domain ${domain} is ready to set up` })).toBeVisible()
  await expect(current(page)).toHaveText('DKIM key')
  expect(await operator.directory.domain(domain)).toMatchObject({ name: domain, kind: 'local', tenant: TENANT.id })

  // an existing domain is kept as it is
  const kept = `${unique('kept')}.test`
  await operator.directory.putDomain({
    name: kept,
    tenant: GLOBEX.id,
    kind: 'local',
    separators: '+-',
    language: 'fr-CA',
  })
  const before = await operator.directory.domain(kept)
  await page.goto('/admin/#/domains/new')
  await page.reload()
  await page.getByLabel('Domain name').fill(kept)
  await page.getByRole('button', { name: 'Create domain' }).click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${kept}/setup$`))
  await expect(current(page)).toHaveText('DKIM key')
  expect(await operator.directory.domain(kept)).toEqual(before)
})

test('AD-DOM-027 / AD-DOM-028 / AD-DOM-029 / AD-DOM-030 / AD-DOM-031: the wizard from the key to Done, with Back at each step', async ({
  page,
  context,
  operator,
  suite,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const domain = `${unique('walk')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/setup`)

  // AD-DOM-027
  await expect(current(page)).toHaveText('DKIM key')
  await page.getByRole('button', { name: 'Next: DNS records' }).click()
  await expect(page.getByRole('alert')).toContainText('Generate a DKIM key first')
  await expect(current(page)).toHaveText('DKIM key')
  await page.getByLabel('Algorithm').selectOption('ed25519-sha256')
  await page.getByRole('button', { name: 'Generate DKIM key' }).click()
  const keys = page.getByRole('list', { name: 'DKIM keys' })
  await expect(keys).toContainText('active')
  await expect(keys).toContainText('ed25519-sha256')
  await expect(page.getByRole('button', { name: 'Generate another key' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.getByRole('button', { name: 'Generate another key' }).click()
  await expect(keys.getByRole('listitem')).toHaveCount(2)
  await expect(keys.getByRole('listitem').filter({ hasText: 'pending' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Next: DNS records' }).click()

  // AD-DOM-028
  await expect(current(page)).toHaveText('DNS records')
  await expect(page.getByRole('region', { name: 'Publish DNS records' })).toBeVisible()
  const records = page.getByRole('table', { name: 'DNS records to publish' })
  const listed = await operator.onboard.records(domain)
  const required = listed.filter((r) => r.required).length
  await expect(page.getByText(`${required} required`, { exact: true })).toBeVisible()
  await expect(page.getByText(`${listed.length - required} optional`, { exact: true })).toBeVisible()
  await expect(records.locator('tbody tr')).toHaveCount(listed.length)
  await page.getByRole('button', { name: 'Back' }).click()
  await expect(current(page)).toHaveText('DKIM key')
  await expect(keys.getByRole('listitem')).toHaveCount(2)
  await page.getByRole('button', { name: 'Next: DNS records' }).click()
  await page.getByRole('button', { name: 'Next: check DNS' }).click()

  // AD-DOM-029: required records missing
  await expect(current(page)).toHaveText('DNS check')
  const check = page.getByRole('table', { name: 'DNS check' })
  await expect(check.locator('[data-check=mx]')).toHaveAttribute('data-status', 'missing')
  await expect(page.getByRole('status').filter({ hasText: 'Needs attention' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Finish', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Finish anyway' })).toHaveClass(/danger/)
  await page.getByRole('button', { name: 'Back' }).click()
  await expect(current(page)).toHaveText('DNS records')
  await page.getByRole('button', { name: 'Next: check DNS' }).click()
  await publish(suite, [...zoneRecords(domain), ...(await operator.onboard.records(domain)), SERVER_PTR])
  await page.getByRole('button', { name: 'Re-check' }).click()
  await expect(check.locator('[data-check=mx]')).toHaveAttribute('data-status', 'ok')
  await expect(page.getByRole('status').filter({ hasText: 'All required records are right' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Finish anyway' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Finish', exact: true }).click()

  // AD-DOM-030
  await expect(current(page)).toHaveText('Done')
  await expect(page.getByRole('status').filter({ hasText: `${domain} is set up.` })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Domain page' })).toHaveAttribute('href', `#/domains/${domain}`)
  await page.getByRole('link', { name: 'Add accounts' }).click()
  await expect(page).toHaveURL(/#\/accounts$/)
})

test('AD-DOM-029: Finish anyway leaves the wizard at Done although required records fail', async ({
  page,
  operator,
}) => {
  const domain = `${unique('any')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/setup`)
  await page.getByRole('button', { name: 'Next: DNS records' }).click()
  await page.getByRole('button', { name: 'Next: check DNS' }).click()
  await page.getByRole('button', { name: 'Finish anyway' }).click()
  await expect(current(page)).toHaveText('Done')
})

test('AD-DOM-032: opening a domain’s setup URL loads it and resumes at the DKIM step with its keys', async ({
  page,
  operator,
}) => {
  const domain = `${unique('res')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  const key = await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/setup`)
  await expect(page.getByRole('heading', { level: 1, name: `Set up ${domain}` })).toBeVisible()
  await expect(current(page)).toHaveText('DKIM key')
  await expect(page.getByRole('list', { name: 'DKIM keys' })).toContainText(key.selector)
  await expect(page.getByRole('list', { name: 'DKIM keys' })).toContainText('active')
  await page.reload()
  await expect(page.getByRole('list', { name: 'DKIM keys' })).toContainText(key.selector)
})

test('AD-DOM-032: the setup URL of a domain that does not exist is refused', async ({ page, operator }) => {
  test.fail(
    true,
    'BUG a2-domains-02: the setup wizard opens for a domain that does not exist and offers to make DKIM keys for it',
  )
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const ghost = `${unique('nosuch')}.test`
  await page.goto(`/admin/#/domains/${ghost}/setup`)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await evidence(page, 'a2-domains-02')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Generate DKIM key' })).toHaveCount(0)
  expect(await operator.directory.domains().then((d) => d.some((x) => x.name === ghost))).toBe(false)
})

test('AD-DOM-033: a tenant admin can open the wizard by its URL; the server refuses at the first step that writes', async ({
  page,
}) => {
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  const menu = page.getByRole('navigation', { name: 'Sections' })
  await expect(menu.getByRole('link', { name: /Add domain/ })).toHaveCount(0)
  await page.goto('/admin/#/domains/new')
  await expect(page.getByRole('heading', { level: 1, name: 'Add a domain' })).toBeVisible()
  await expect(page.getByLabel('Tenant')).toHaveCount(0)
  const name = `${unique('tnt')}.test`
  await page.getByLabel('Domain name').fill(name)
  await page.getByRole('button', { name: 'Create domain' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(current(page)).toHaveText('Domain')
  await evidence(page, 'a2-domains-obs-wizard-tenant-admin')

  await page.goto(`/admin/#/domains/${TENANT.domain}/setup`)
  await expect(current(page)).toHaveText('DKIM key')
  await page.getByRole('button', { name: 'Generate DKIM key' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByRole('list', { name: 'DKIM keys' })).toHaveCount(0)
})
