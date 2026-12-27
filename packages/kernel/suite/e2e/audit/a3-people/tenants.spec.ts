import { expect, type Page, test } from '@playwright/test'
import {
  freshServer,
  OPERATOR,
  operatorApi,
  signIn,
  TENANT,
  TENANT_ADMIN,
  unique,
  url,
  watchErrors,
} from './support.ts'

const toast = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text })
const asOperator = (page: Page) => signIn(page, OPERATOR.username, OPERATOR.password)
const table = (page: Page) => page.getByRole('table', { name: 'Tenants' })

async function save(page: Page, id: string, name?: string) {
  const form = page.getByRole('region', { name: 'Add or rename a tenant' })
  await form.getByLabel('Tenant id').fill(id)
  await form.getByLabel('Name', { exact: true }).fill(name ?? '')
  await form.getByRole('button', { name: 'Save tenant' }).click()
}

test.describe('tenants', () => {
  test('AD-TEN-001: the list explains tenants and shows id and name; with none it says so; a tenant admin has no such page', async ({
    page,
    browser,
  }) => {
    const errors = watchErrors(page)
    await asOperator(page)
    await page.getByRole('link', { name: 'Tenants' }).click()
    await expect(
      page.getByText(
        'A tenant groups domains and accounts; its tenant admins manage only those. Assign domains and accounts to a tenant from their pages.',
      ),
    ).toBeVisible()
    await expect(table(page).getByRole('columnheader')).toHaveText(['Id', 'Name', 'Actions'])
    await expect(table(page).getByRole('row').filter({ hasText: TENANT.id })).toContainText(TENANT.name)
    expect(errors).toEqual([])

    const empty = await freshServer()
    try {
      const context = await browser.newContext({ baseURL: empty.url })
      const fresh = await context.newPage()
      await signIn(fresh, OPERATOR.username, OPERATOR.password)
      await fresh.getByRole('link', { name: 'Tenants' }).click()
      await expect(fresh.getByText('No tenants.')).toBeVisible()
      await expect(table(fresh)).toHaveCount(0)
      await context.close()
    } finally {
      await empty.close()
    }

    const context = await browser.newContext({ baseURL: url() })
    const admin = await context.newPage()
    await signIn(admin, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await expect(
      admin.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Tenants' }),
    ).toHaveCount(0)
    await admin.goto('/admin/#/tenants')
    await expect(admin.getByRole('heading', { level: 1, name: 'Not available' })).toBeVisible()
    await context.close()
  })

  test('AD-TEN-002: a tenant is added by id and name; the id is lower-cased and checked; no name falls back to the id; the same id renames', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const stamp = unique('t').toLowerCase()
    await asOperator(page)
    await page.getByRole('link', { name: 'Tenants' }).click()
    const alert = page.getByRole('alert')
    for (const bad of ['has space', 'under_score', '-leading', 'dot.ted', 'a'.repeat(64), 'é']) {
      await save(page, bad, 'x')
      await expect(alert).toHaveText('The id is lower-case letters, digits and dashes.')
    }
    expect((await directory.tenants()).map((t) => t.id)).not.toContain('has space')

    await save(page, `  ${stamp.toUpperCase()}-A  `, 'First Name')
    await expect(toast(page, `Saved tenant ${stamp}-a`)).toBeVisible()
    await expect(alert).toHaveCount(0)
    const row = table(page)
      .getByRole('row')
      .filter({ hasText: `${stamp}-a` })
    await expect(row).toContainText('First Name')
    await save(page, `${stamp}-a`, 'Renamed')
    await expect(row).toContainText('Renamed')
    await expect(
      table(page)
        .getByRole('row')
        .filter({ hasText: `${stamp}-a` }),
    ).toHaveCount(1)
    await save(page, `${stamp}-b`)
    const blank = table(page)
      .getByRole('row')
      .filter({ hasText: `${stamp}-b` })
    await expect(blank.getByRole('cell').first()).toHaveText(`${stamp}-b`)
    expect((await directory.tenants()).find((t) => t.id === `${stamp}-b`)?.name).toBe(`${stamp}-b`)
    const longest = 'a'.repeat(63)
    await save(page, longest, 'Longest')
    await expect(toast(page, `Saved tenant ${longest}`)).toBeVisible()
    expect(errors).toEqual([])
    for (const id of [`${stamp}-a`, `${stamp}-b`, longest]) await directory.deleteTenant(id)
  })

  test('AD-TEN-003: Delete asks first and removes an empty tenant; one that still owns a domain or an account is refused', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const stamp = unique('d').toLowerCase()
    const used = `${stamp}-used`
    const withAccount = `${stamp}-acct`
    const empty = `${stamp}-empty`
    for (const id of [used, withAccount, empty]) await directory.putTenant({ id, name: id })
    await directory.putDomain({ name: `${used}.test`, tenant: used, kind: 'local' })
    const user = await directory.createPrincipal({
      name: `${stamp}@admin.test`,
      emails: [`${stamp}@admin.test`],
      tenant: withAccount,
    })
    await asOperator(page)
    await page.getByRole('link', { name: 'Tenants' }).click()
    const row = (id: string) => table(page).getByRole('row').filter({ hasText: id })
    await row(empty).getByRole('button', { name: 'Delete' }).click()
    await expect(row(empty)).toContainText(`Delete tenant ${empty}?`)
    await row(empty).getByRole('button', { name: 'Cancel' }).click()
    await expect(row(empty)).toBeVisible()
    await row(empty).getByRole('button', { name: 'Delete' }).click()
    await row(empty).getByRole('button', { name: 'Confirm' }).click()
    await expect(toast(page, `Deleted tenant ${empty}`)).toBeVisible()
    await expect(row(empty)).toHaveCount(0)
    for (const id of [used, withAccount]) {
      await row(id).getByRole('button', { name: 'Delete' }).click()
      await row(id).getByRole('button', { name: 'Confirm' }).click()
      await expect(page.getByRole('alert')).toContainText('It is still in use. Remove what depends on it first.')
      await expect(row(id)).toBeVisible()
    }
    expect((await directory.tenants()).map((t) => t.id)).toEqual(expect.arrayContaining([used, withAccount]))
    expect(errors).toEqual([])
    await directory.deletePrincipal(user.id)
    await directory.deleteDomain(`${used}.test`)
    for (const id of [used, withAccount]) await directory.deleteTenant(id)
  })

  test('AD-TEN-004: a domain and an account are put in a tenant from their pages, and its tenant admin then sees them', async ({
    page,
    browser,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const id = unique('a').toLowerCase()
    await directory.putTenant({ id, name: 'Assigned' })
    const domain = `${id}.test`
    const boss = `boss@${domain}`
    await asOperator(page)
    await page.goto('/admin/#/domains/new')
    await page.getByLabel('Domain name').fill(domain)
    await page.getByRole('combobox', { name: 'Tenant' }).selectOption(id)
    await page.getByRole('button', { name: 'Create domain' }).click()
    await expect(toast(page, `Domain ${domain} is ready to set up`)).toBeVisible()
    expect((await directory.domain(domain)).tenant).toBe(id)
    await page.getByRole('link', { name: 'Domains', exact: true }).click()
    await expect(
      page.getByRole('table', { name: 'Domains' }).getByRole('row').filter({ hasText: domain }),
    ).toContainText(id)

    await page.getByRole('link', { name: 'Accounts', exact: true }).click()
    const form = page.getByRole('region', { name: 'New account' })
    await form.getByLabel('Email address').fill(boss)
    await form.getByLabel('Password', { exact: true }).fill('assigned-pass-1')
    await form.getByLabel('Repeat password').fill('assigned-pass-1')
    await form.getByRole('combobox', { name: 'Tenant', exact: true }).selectOption(id)
    await form.getByLabel('Tenant admin (this tenant)').check()
    await form.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('heading', { level: 1, name: boss })).toBeVisible()
    // an existing account can be moved from its page
    const plain = `plain@admin.test`
    const moved = await directory.createPrincipal({
      name: `${unique('mv')}@admin.test`,
      emails: [`${unique('mv')}@admin.test`],
    })
    await page.goto(`/admin/#/accounts/${encodeURIComponent(moved.id)}`)
    const profile = page.getByRole('region', { name: 'Profile' })
    await profile.getByRole('combobox', { name: 'Tenant' }).selectOption(id)
    await profile.getByRole('button', { name: 'Save' }).click()
    await expect(toast(page, `Saved ${moved.name}`)).toBeVisible()
    expect((await directory.principal(moved.id)).tenant).toBe(id)

    const context = await browser.newContext({ baseURL: url() })
    const admin = await context.newPage()
    await signIn(admin, boss, 'assigned-pass-1')
    await expect(admin.getByRole('table', { name: 'Domains' })).toContainText(domain)
    await expect(admin.getByRole('table', { name: 'Domains' })).not.toContainText(TENANT.domain)
    await admin.getByRole('link', { name: 'Accounts', exact: true }).click()
    await expect(admin.getByRole('table', { name: 'Accounts' })).toContainText(boss)
    await expect(admin.getByRole('table', { name: 'Accounts' })).toContainText(moved.name)
    await expect(admin.getByRole('table', { name: 'Accounts' })).not.toContainText(plain)
    await expect(admin.getByRole('table', { name: 'Accounts' })).not.toContainText('worker@acme.test')
    expect(errors).toEqual([])
    await context.close()
    for (const n of [boss, moved.name])
      await directory.deletePrincipal((await directory.principals({ search: n })).items[0]?.id as string)
    await directory.deleteDomain(domain)
    await directory.deleteTenant(id)
  })
})
