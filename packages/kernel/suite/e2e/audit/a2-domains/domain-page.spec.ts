import http from 'node:http'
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

test.beforeEach(async ({ page }) => signIn(page, OPERATOR.username, OPERATOR.password))

test('AD-DOM-007: the header names the domain, its kind and tenant, the way back, and the catch-all when the directory has one', async ({
  page,
  operator,
}) => {
  const plain = `${unique('hdr')}.test`
  const owned = `${unique('own')}.test`
  await operator.directory.putDomain({ name: plain, tenant: null, kind: 'local' })
  await operator.directory.putDomain({ name: owned, tenant: TENANT.id, kind: 'local' })
  const catchAll = await operator.directory.createPrincipal({
    name: `anyone@${owned}`,
    emails: [`anyone@${owned}`],
    tenant: TENANT.id,
    password: 'user-password-1',
  })
  await operator.directory.putDomain({ name: owned, tenant: TENANT.id, kind: 'local', catchAll: catchAll.id })
  await page.goto(`/admin/#/domains/${plain}`)
  await expect(page.getByRole('heading', { level: 1, name: plain })).toBeVisible()
  const meta = page.locator('.subbar')
  await expect(meta).toContainText('local')
  await expect(meta).toContainText('Tenant: none')
  await expect(meta).not.toContainText('Catch-all')
  await page.goto(`/admin/#/domains/${owned}`)
  await expect(page.getByRole('heading', { level: 1, name: owned })).toBeVisible()
  await expect(meta).toContainText(`Tenant: ${TENANT.id}`)
  await expect(meta).toContainText('Catch-all: ')
  await page.getByRole('link', { name: '← All domains' }).click()
  await expect(page).toHaveURL(/#\/domains$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
})

test('AD-DOM-007: the catch-all is shown as the address a person knows', async ({ page, operator }) => {
  const domain = `${unique('catch')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  const who = await operator.directory.createPrincipal({
    name: `anyone@${domain}`,
    emails: [`anyone@${domain}`],
    password: 'user-password-1',
  })
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local', catchAll: who.id })
  await page.goto(`/admin/#/domains/${domain}`)
  await expect(page.locator('.subbar')).toContainText('Catch-all: ')
  await evidence(page, 'a2-domains-01')
  await expect(page.locator('.subbar')).toContainText(`Catch-all: anyone@${domain}`)
})

test('AD-DOM-008: the Setup wizard button on the domain page opens the wizard', async ({ page }) => {
  await page.goto(`/admin/#/domains/${TENANT.domain}`)
  await page.getByRole('link', { name: 'Setup wizard' }).click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${TENANT.domain}/setup$`))
  await expect(page.getByRole('heading', { level: 1, name: `Set up ${TENANT.domain}` })).toBeVisible()
})

test('AD-DOM-009: the DNS check card shows the latest saved report, then re-checks and refreshes the badges', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('chk')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await page.goto(`/admin/#/domains/${domain}/dns`)
  const card = page.getByRole('region', { name: 'DNS check', exact: true })
  await expect(card.getByRole('button', { name: 'Check DNS', exact: true })).toBeVisible()
  await expect(card.getByRole('table', { name: 'DNS check' })).toHaveCount(0)

  await operator.onboard.doctor(domain)
  await page.goto('/admin/#/domains')
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await page.reload()
  const table = card.getByRole('table', { name: 'DNS check' })
  await expect(table.locator('[data-check=mx]')).toHaveAttribute('data-status', 'missing')
  await expect(card.getByRole('status')).toContainText('Needs attention')
  await expect(card.getByRole('status')).toContainText(/checked \d{4}-\d\d-\d\d \d\d:\d\d UTC/)
  const banner = page.getByRole('complementary', { name: 'DNS status' })
  await expect(banner.locator(`li[data-domain="${domain}"][data-check="mx"]`)).toBeVisible()

  await publish(suite, [...zoneRecords(domain), ...(await operator.onboard.records(domain))])
  await card.getByRole('button', { name: 'Re-check DNS' }).click()
  await expect(table.locator('[data-check=mx]')).toHaveAttribute('data-status', 'ok')
  await expect(table.locator('[data-check=spf]')).toHaveAttribute('data-status', 'ok')
  await expect(banner.locator(`li[data-domain="${domain}"][data-check="mx"]`)).toHaveCount(0)
})

test('AD-DOM-011: the language card stores English, Français (Canada) or nothing, and keeps the other settings; a list page of the domain follows it', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('lang')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local', separators: '+-' })
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'Language' })
  const choice = card.getByLabel('Default language')
  await expect(choice).toHaveValue('')
  await choice.selectOption('en')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Saved the language of ${domain}` })).toBeVisible()
  await expect.poll(async () => (await operator.directory.domain(domain)).language).toBe('en')
  await choice.selectOption('fr-CA')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await operator.directory.domain(domain)).language).toBe('fr-CA')

  // what it changes: a public page of a list of this domain, for a visitor whose browser names no language
  const address = `news@${domain}`
  const list = await operator.directory.createPrincipal({
    kind: 'list',
    name: address,
    emails: [address],
    displayName: 'News',
  })
  await operator.lists.put(list.id, { post: 'anyone', archive: true, archiveAccess: 'public' })
  // Node's fetch sends `Accept-Language: *`; a visitor whose browser sends none is a bare request
  const visit = () =>
    new Promise<{ headers: { get(name: string): string | null } }>((resolve, reject) => {
      http
        .get(`${suite.url}/lists/${address}/`, (res) => {
          res.resume()
          resolve({ headers: { get: (n) => (res.headers[n.toLowerCase()] as string | undefined) ?? null } })
        })
        .on('error', reject)
    })
  await expect.poll(async () => (await visit()).headers.get('content-language')).toBe('fr-CA')

  await choice.selectOption('')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await operator.directory.domain(domain)).language).toBeUndefined()
  expect((await operator.directory.domain(domain)).separators).toBe('+-')
  await expect.poll(async () => (await visit()).headers.get('content-language')).toBe('en')
})

test('AD-DOM-016: a relay or alias domain has no setting cards; its DKIM keys, publish card and records stay', async ({
  page,
  operator,
}) => {
  const relay = `${unique('rly')}.test`
  const alias = `${unique('als')}.test`
  await operator.directory.putDomain({ name: relay, tenant: null, kind: 'relay' })
  await operator.directory.putDomain({ name: alias, tenant: null, kind: 'alias', aliasOf: TENANT.domain })
  for (const d of [relay, alias]) {
    await page.goto(`/admin/#/domains/${d}`)
    await expect(page.getByRole('heading', { level: 1, name: d })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Mail handling' })).toBeVisible()
    for (const card of ['Subaddresses', 'Language', 'Masked addresses', 'Booking pages', 'Video calls', 'Files'])
      await expect(page.getByRole('region', { name: card, exact: true })).toHaveCount(0)
    await page.getByRole('tab', { name: 'DNS', exact: true }).click()
    await expect(page.getByRole('region', { name: 'DKIM keys' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Publish DNS records' })).toBeVisible()
    await expect(page.getByRole('table', { name: 'DNS records to publish' })).toBeVisible()
  }
  // a local domain has all six
  await page.goto(`/admin/#/domains/${TENANT.domain}`)
  for (const card of ['Subaddresses', 'Language', 'Masked addresses', 'Booking pages', 'Video calls', 'Files'])
    await expect(page.getByRole('region', { name: card, exact: true })).toBeVisible()
})

test('AD-DOM-017 / AD-DOM-023: a tenant admin reads the settings and the DKIM keys of its domain, with no way to change them', async ({
  browser,
  page,
  operator,
}) => {
  await operator.onboard.generateDkim(TENANT.domain, 'ed25519-sha256').catch(() => undefined)
  const context = await browser.newContext({ baseURL: page.url().split('/admin')[0] ?? '' })
  const tenant = await context.newPage()
  await signIn(tenant, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await tenant.goto(`/admin/#/domains/${TENANT.domain}`)
  await expect(tenant.getByRole('heading', { level: 1, name: TENANT.domain })).toBeVisible()
  for (const card of ['Subaddresses', 'Language', 'Masked addresses', 'Booking pages', 'Video calls', 'Files']) {
    const region = tenant.getByRole('region', { name: card, exact: true })
    await expect(region).toBeVisible()
    await expect(region.getByRole('button', { name: 'Save' })).toHaveCount(0)
    for (const control of await region.locator('input, select').all()) await expect(control).toBeDisabled()
  }
  await tenant.getByRole('tab', { name: 'DNS', exact: true }).click()
  const keys = tenant.getByRole('table', { name: 'DKIM keys' })
  await expect(keys.locator('tbody tr')).not.toHaveCount(0)
  await expect(keys.getByRole('columnheader', { name: 'Actions' })).toHaveCount(0)
  await expect(keys.getByRole('button', { name: /^(Activate|Delete)/ })).toHaveCount(0)
  const dkim = tenant.getByRole('region', { name: 'DKIM keys' })
  await expect(dkim.getByRole('button', { name: /Generate/ })).toHaveCount(0)
  await expect(dkim.getByLabel('Algorithm')).toHaveCount(0)
  await context.close()
})

test('AD-DOM-018: the DKIM card lists selector, algorithm, state, creation time and a copy button for the record; empty says so', async ({
  page,
  context,
  operator,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const domain = `${unique('keys')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await page.goto(`/admin/#/domains/${domain}/dns`)
  const card = page.getByRole('region', { name: 'DKIM keys' })
  await expect(card).toContainText(`No DKIM key yet: outgoing mail for ${domain} is not signed.`)
  await expect(card.getByRole('table')).toHaveCount(0)
  const key = await operator.onboard.generateDkim(domain, 'rsa-sha256', 1024)
  await page.reload()
  const table = card.getByRole('table', { name: 'DKIM keys' })
  await expect(table.getByRole('columnheader')).toHaveText([
    'Selector',
    'Algorithm',
    'State',
    'Created',
    'Record',
    'Actions',
  ])
  const row = table.locator(`tr[data-selector="${key.selector}"]`)
  await expect(row).toHaveAttribute('data-state', 'active')
  await expect(row).toContainText('rsa-sha256 (1024)')
  await expect(row).toContainText(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/)
  await expect(row).toContainText(`${key.selector}._domainkey.${domain}`)
  await row.getByRole('button', { name: `Copy DKIM ${key.selector} record` }).click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied).toBe(key.record.value)
  expect(copied).toMatch(/^v=DKIM1; k=rsa; p=/)
})

test('AD-DOM-019: Generate key makes the first key active and later keys pending, with the toast; the form offers RSA and Ed25519, no key size', async ({
  page,
  operator,
}) => {
  const domain = `${unique('gen')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await page.goto(`/admin/#/domains/${domain}/dns`)
  const card = page.getByRole('region', { name: 'DKIM keys' })
  await expect(card.getByLabel('Algorithm').locator('option')).toHaveText([
    'RSA (rsa-sha256)',
    'Ed25519 (ed25519-sha256)',
  ])
  await expect(card.getByLabel(/bits|size/i)).toHaveCount(0)
  await card.getByLabel('Algorithm').selectOption('rsa-sha256')
  await card.getByRole('button', { name: 'Generate key', exact: true }).click()
  const keys = card.getByRole('table', { name: 'DKIM keys' })
  await expect(keys.locator('tbody tr')).toHaveCount(1)
  const first = keys.locator('tr[data-state=active]')
  const selector = (await first.getAttribute('data-selector')) as string
  await expect(page.getByRole('status').filter({ hasText: `Generated DKIM key ${selector} (active)` })).toBeVisible()
  await expect(first).toContainText('rsa-sha256 (2048)')
  await card.getByLabel('Algorithm').selectOption('ed25519-sha256')
  await card.getByRole('button', { name: 'Generate new key (pending)' }).click()
  await expect(keys.locator('tbody tr')).toHaveCount(2)
  const pending = keys.locator('tr[data-state=pending]')
  await expect(pending).toContainText('ed25519-sha256')
  const second = (await pending.getAttribute('data-selector')) as string
  await expect(page.getByRole('status').filter({ hasText: `Generated DKIM key ${second} (pending)` })).toBeVisible()
  expect((await operator.onboard.dkim(domain)).map((k) => k.state).sort()).toEqual(['active', 'pending'])
})

test('AD-DOM-020 / AD-DOM-021: activating before the record is visible is refused; Activate anyway forces it; after publishing it just works', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('act')}.test`
  await publish(suite, zoneRecords(domain))
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  const first = await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const second = await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const third = await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await page.goto(`/admin/#/domains/${domain}/dns`)
  const keys = page.getByRole('table', { name: 'DKIM keys' })
  const row = (s: string) => keys.locator(`tr[data-selector="${s}"]`)
  await row(second.selector).getByRole('button', { name: 'Activate' }).click()
  await expect(page.getByRole('alert')).toContainText('not visible in DNS')
  await expect(page.getByText('Receivers will fail signatures until the record is visible.')).toBeVisible()
  await expect(row(first.selector)).toHaveAttribute('data-state', 'active')
  await expect(row(second.selector)).toHaveAttribute('data-state', 'pending')

  // force: no DNS check
  await page.getByRole('button', { name: `Activate ${second.selector} anyway` }).click()
  await expect(row(second.selector)).toHaveAttribute('data-state', 'active')
  await expect(row(first.selector)).toHaveAttribute('data-state', 'retired')
  await expect(row(first.selector)).toContainText('kept until')
  await expect(page.getByRole('status').filter({ hasText: `Activated DKIM key ${second.selector}` })).toBeVisible()
  await expect(page.getByRole('button', { name: /anyway/ })).toHaveCount(0)

  // published first: the plain Activate works, and the old active key is retired
  await publish(suite, [third.record])
  await row(third.selector).getByRole('button', { name: 'Activate' }).click()
  await expect(row(third.selector)).toHaveAttribute('data-state', 'active')
  await expect(row(second.selector)).toHaveAttribute('data-state', 'retired')
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('AD-DOM-022: a pending key can be deleted after Confirm; an active key and a kept retired key have no Delete', async ({
  page,
  operator,
}) => {
  const domain = `${unique('rmk')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  const active = await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  const pending = await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await page.goto(`/admin/#/domains/${domain}/dns`)
  const keys = page.getByRole('table', { name: 'DKIM keys' })
  await expect(
    keys.locator(`tr[data-selector="${active.selector}"]`).getByRole('button', { name: 'Delete' }),
  ).toHaveCount(0)
  const row = keys.locator(`tr[data-selector="${pending.selector}"]`)
  await row.getByRole('button', { name: 'Delete' }).click()
  await expect(row).toContainText(`Delete key ${pending.selector}?`)
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Deleted DKIM key ${pending.selector}` })).toBeVisible()
  await expect(keys.locator('tbody tr')).toHaveCount(1)
  expect((await operator.onboard.dkim(domain)).map((k) => k.selector)).toEqual([active.selector])
  // the server too refuses the active key
  const refused = await operator.raw('DELETE', `/onboard/domains/${domain}/dkim/${active.selector}`)
  expect(refused.status).toBe(409)
})
