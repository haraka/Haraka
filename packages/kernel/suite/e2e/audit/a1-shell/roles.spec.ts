import type { Page } from '@playwright/test'
import { ApiError } from '../../../src/admin-ui/api.ts'
import {
  type Clients,
  clientsOf,
  evidence,
  expect,
  nav,
  OPERATOR,
  signIn,
  TENANT,
  TENANT_ADMIN,
  test,
  unique,
} from './support.ts'

const h1 = (page: Page, name: string | RegExp) => page.getByRole('heading', { level: 1, name })

/** The status a call ends with: 200 for a success, else the refusal's. */
const status = async (call: () => Promise<unknown>): Promise<number> => {
  try {
    await call()
    return 200
  } catch (err) {
    if (err instanceof ApiError) return err.status
    throw err
  }
}

async function makeTenant(op: Clients) {
  const id = unique('iso')
  const domain = `${id}.test`
  await op.directory.putTenant({ id, name: `Isolated ${id}` })
  await op.directory.putDomain({ name: domain, tenant: id, kind: 'local' })
  const name = `member@${domain}`
  const member = await op.directory.createPrincipal({ name, emails: [name], tenant: id, password: 'member-password-1' })
  const alias = `info@${domain}`
  await op.directory.putAlias(alias, [name])
  return { id, domain, member, alias }
}

test('AD-ROLE-002: a tenant admin manages aliases, groups and accounts of its own tenant', async ({ page, watch }) => {
  watch.allow(/status of (403|404)/)
  const op = await clientsOf(OPERATOR)
  const other = await makeTenant(op)
  const worker = `${unique('wk')}@${TENANT.domain}`
  const person = await op.directory.createPrincipal({
    name: worker,
    emails: [worker],
    tenant: TENANT.id,
    password: 'worker-password-1',
  })
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)

  await test.step('aliases: only its own domains, create and delete', async () => {
    await page.goto('/admin/#/aliases')
    await expect(h1(page, 'Aliases')).toBeVisible()
    const domains = page.locator('.toolbar select')
    await expect(domains.locator('option')).toHaveText(['All', TENANT.domain])
    const alias = `${unique('al')}@${TENANT.domain}`
    await page.getByLabel('Alias address').fill(alias)
    await page.getByLabel('Targets (addresses').fill(worker)
    await page.getByRole('button', { name: 'Save alias' }).click()
    const row = page.getByRole('row').filter({ hasText: alias })
    await expect(row).toContainText(worker)
    await row.getByRole('button', { name: 'Delete' }).click()
    await row.getByRole('button', { name: 'Confirm' }).click()
    await expect(row).toHaveCount(0)
    // an address in another tenant's domain is refused
    await page.getByLabel('Alias address').fill(`x@${other.domain}`)
    await page.getByLabel('Targets (addresses').fill(worker)
    await page.getByRole('button', { name: 'Save alias' }).click()
    await expect(page.getByRole('alert').first()).toBeVisible()
    await expect(page.getByRole('row').filter({ hasText: other.domain })).toHaveCount(0)
  })

  await test.step('groups: create, add a member, delete', async () => {
    await page.goto('/admin/#/groups')
    const address = `${unique('team')}@${TENANT.domain}`
    await page.getByLabel('Address', { exact: true }).fill(address)
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.getByRole('status').filter({ hasText: `Created ${address}` })).toBeVisible()
    await expect(h1(page, address)).toBeVisible()
    await page.getByLabel('Add member by address').fill(worker)
    await page.getByRole('button', { name: 'Add member' }).click()
    await expect(page.getByRole('table', { name: 'Members' })).toContainText(worker)
    // a tenant admin's group page has no mailing-list card and no held count
    await expect(page.getByText(/held for moderation/)).toHaveCount(0)
    await page.getByRole('button', { name: 'Delete group' }).click()
    await page.getByRole('button', { name: 'Confirm' }).click()
    await expect(h1(page, 'Groups & lists')).toBeVisible()
  })

  await test.step('accounts: app password, sign out everywhere, no tenant or operator controls', async () => {
    await page.goto('/admin/#/accounts')
    await expect(page.getByRole('combobox', { name: 'Tenant', exact: true })).toHaveCount(0)
    await expect(page.getByLabel('Operator (everything)')).toHaveCount(0)
    await page.goto(`/admin/#/accounts/${person.id}`)
    await expect(h1(page, new RegExp(worker))).toBeVisible()
    const apps = page.getByRole('region', { name: 'App passwords' })
    await apps.getByLabel('Label').fill('Created by the tenant admin')
    await apps.getByRole('button', { name: 'Create app password' }).click()
    await expect(apps.locator('[data-secret]')).toBeVisible()
    await apps.getByRole('button', { name: 'Done' }).click()
    await expect(apps.getByRole('row').filter({ hasText: 'Created by the tenant admin' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Connected apps' })).toHaveCount(0)
    const out = page.getByRole('region', { name: 'Sign out everywhere' })
    await out.getByRole('button', { name: 'Sign out everywhere' }).click()
    await out.getByRole('button', { name: 'Confirm' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'was signed out everywhere' })).toBeVisible()
    // what the server stored: the app password is gone
    await expect
      .poll(async () => (await op.directory.credentials(person.id)).filter((c) => c.kind === 'app-password').length)
      .toBe(0)
  })

  await test.step('domains: no blocklists card, no to-do counts for held posts', async () => {
    await page.goto(`/admin/#/domains/${TENANT.domain}`)
    await expect(h1(page, TENANT.domain)).toBeVisible()
    await expect(page.getByRole('region', { name: /blocklist/i })).toHaveCount(0)
    await expect(nav(page).locator('a[href="#/groups"] .nav-badge')).toHaveCount(0)
  })
  await op.directory.deletePrincipal(person.id)
})

test('AD-ROLE-004: a tenant-admin role without a tenant is a plain user', async ({ page }) => {
  const op = await clientsOf(OPERATOR)
  const name = `${unique('notenant')}@admin.test`
  const made = await op.directory
    .createPrincipal({ name, emails: [name], password: 'user-password-1', roles: ['tenant-admin'] })
    .catch((err: Error) => err)
  test.skip(made instanceof Error, `the server refuses to create such a principal: ${(made as Error).message}`)
  await signIn(page, name, 'user-password-1')
  await expect(nav(page).getByRole('link')).toHaveText(['My account'])
  await expect(h1(page, 'My account')).toBeVisible()
  await page.goto('/admin/#/domains')
  await expect(h1(page, 'Not available')).toBeVisible()
})

test('AD-ROLE-005: a tenant admin gets 404, never 403, for another tenant, and 403 for operators of its own', async () => {
  const op = await clientsOf(OPERATOR)
  const other = await makeTenant(op)
  const boss = await clientsOf(TENANT_ADMIN)
  const operatorName = `${unique('op')}@${TENANT.domain}`
  const operatorOfTenant = await op.directory.createPrincipal({
    name: operatorName,
    emails: [operatorName],
    tenant: TENANT.id,
    roles: ['operator'],
    password: 'operator-password-1',
  })
  try {
    const refused: Record<string, number> = {
      principal: await status(() => boss.directory.principal(other.member.id)),
      'principal patch': await status(() => boss.directory.updatePrincipal(other.member.id, { displayName: 'x' })),
      'principal delete': await status(() => boss.directory.deletePrincipal(other.member.id)),
      domain: await status(() => boss.directory.domain(other.domain)),
      'dns report': await status(() => boss.api.get(`/onboard/domains/${other.domain}/report`)),
      'dns doctor': await status(() => boss.onboard.doctor(other.domain)),
      usage: await status(() => boss.api.get(`/store/usage/${other.member.id}`)),
      credentials: await status(() => boss.directory.credentials(other.member.id)),
    }
    expect(refused).toEqual(Object.fromEntries(Object.keys(refused).map((k) => [k, 404])))
    // the same refusal for a domain that does not exist and one of another tenant: the answer tells nothing about which
    const missing = await status(() => boss.directory.putAlias(`new@${unique('nowhere')}.test`, [other.member.name]))
    expect(await status(() => boss.directory.putAlias(`new@${other.domain}`, [other.member.name])), 'alias put').toBe(
      missing,
    )
    expect(await status(() => boss.directory.deleteAlias(other.alias)), 'alias delete').toBe(
      await status(() => boss.directory.deleteAlias(`nobody@${unique('nowhere')}.test`)),
    )
    expect(await status(() => boss.directory.principal(operatorOfTenant.id))).toBe(403)
    expect(await status(() => boss.directory.updatePrincipal(operatorOfTenant.id, { displayName: 'x' }))).toBe(403)
    // nothing of the other tenant leaks into the lists
    const names = (await boss.directory.principals({ limit: 200 })).items.map((p) => p.name)
    expect(names).not.toContain(other.member.name)
    expect((await boss.directory.domains()).map((d) => d.name)).not.toContain(other.domain)
    expect((await boss.directory.aliases()).map((a) => a.address)).not.toContain(other.alias)
  } finally {
    await op.directory.deletePrincipal(operatorOfTenant.id)
  }
})

test('AD-ROLE-006: after the tenant-admin role is removed the menu stays until reload and the API refuses', async ({
  page,
  watch,
}) => {
  watch.allow(/status of 403/)
  const op = await clientsOf(OPERATOR)
  const name = `${unique('demoted-ta')}@${TENANT.domain}`
  const admin = await op.directory.createPrincipal({
    name,
    emails: [name],
    tenant: TENANT.id,
    roles: ['tenant-admin'],
    password: 'admin-password-1',
  })
  await signIn(page, name, 'admin-password-1')
  const links = nav(page).getByRole('link')
  await expect(links).toHaveCount(5)
  await op.directory.updatePrincipal(admin.id, { roles: [] })
  await page.getByRole('link', { name: 'Accounts', exact: true }).click()
  await expect(page.getByRole('alert').first()).toContainText('You do not have permission to do that.')
  await expect(links).toHaveCount(5)
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
  await page.reload()
  await expect(links).toHaveCount(1)
  await expect(h1(page, 'Not available')).toBeVisible()
})

test('AD-ROLE-002: after Sign out everywhere the account page no longer lists the revoked app passwords', async ({
  page,
}) => {
  test.fail(true, 'BUG a1-shell-05: the App passwords list keeps the revoked entries until the page is reloaded')
  const op = await clientsOf(OPERATOR)
  const name = `${unique('stale')}@${TENANT.domain}`
  const person = await op.directory.createPrincipal({
    name,
    emails: [name],
    tenant: TENANT.id,
    password: 'worker-password-1',
  })
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await page.goto(`/admin/#/accounts/${person.id}`)
  const apps = page.getByRole('region', { name: 'App passwords' })
  await apps.getByLabel('Label').fill('Soon revoked')
  await apps.getByRole('button', { name: 'Create app password' }).click()
  await apps.getByRole('button', { name: 'Done' }).click()
  await expect(apps.getByRole('row').filter({ hasText: 'Soon revoked' })).toBeVisible()
  const out = page.getByRole('region', { name: 'Sign out everywhere' })
  await out.getByRole('button', { name: 'Sign out everywhere' }).click()
  await out.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'was signed out everywhere' })).toBeVisible()
  await evidence(page, 'a1-shell-05')
  await expect(apps.getByText('No app passwords.')).toBeVisible({ timeout: 3000 })
  await op.directory.deletePrincipal(person.id)
})

test('AD-ROLE-007: there is no read-only or auditor role: the form offers two roles and the server refuses any other', async ({
  page,
}) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/accounts')
  const roles = page.getByRole('group', { name: 'Roles' })
  await expect(roles.getByRole('checkbox')).toHaveCount(2)
  await expect(roles.getByRole('checkbox')).toHaveCount(2)
  await expect(roles).toContainText('Operator (everything)')
  await expect(roles).toContainText('Tenant admin (this tenant)')
  const op = await clientsOf(OPERATOR)
  const name = `${unique('auditor')}@admin.test`
  const status = await op.api
    .post('/directory/principals', { name, emails: [name], password: 'user-password-1', roles: ['auditor'] })
    .then(
      () => 200,
      (err: { status: number }) => err.status,
    )
  expect(status).toBe(400)
})
