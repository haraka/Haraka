import { expect, type Page, test } from '@playwright/test'
import { measureFit } from '../../support/fit.ts'
import { OPERATOR, operatorApi, person, signIn, TENANT, unique, watchErrors } from './support.ts'

/** Nothing scrolls sideways and no control or heading text is cut, at the phone's width. */
async function fits(page: Page, screen: string) {
  const fit = await measureFit(page)
  expect(fit.page, `${screen}: the page scrolls sideways`).toBeLessThanOrEqual(fit.window)
  expect([...fit.clipped, ...fit.outside], `${screen}: cut text`).toEqual([])
}

const hash = (page: Page, route: string) => page.goto(`/admin/#/${route}`)
const heading = (page: Page) => expect(page.locator('#page-title')).toBeVisible()

test.beforeEach(async ({ page }) => signIn(page, OPERATOR.username, OPERATOR.password))

test('AD-ACC-001 AD-ACC-004 AD-ACC-010 AD-ACC-013 on a phone: the accounts list, the New account form and an account page fit, and an account is created', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const owner = await person('ph-acct')
  await directory.updatePrincipal(owner.id, { displayName: 'Marie-Hélène Tremblay-Gagnon de la Rivière' })
  await hash(page, 'accounts')
  await heading(page)
  await fits(page, 'accounts')
  const name = `${unique('phone')}@admin.test`
  const form = page.getByRole('region', { name: 'New account' })
  await form.getByLabel('Email address').fill(name)
  await form.getByLabel('Storage').fill('1 GB')
  await form.getByRole('button', { name: 'Create account' }).click()
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
  await fits(page, 'new account page')
  await hash(page, `accounts/${encodeURIComponent(owner.id)}`)
  await expect(page.getByRole('region', { name: 'App passwords' })).toBeVisible()
  await fits(page, 'account page')
  expect(errors).toEqual([])
  await directory.deletePrincipal((await directory.principals({ search: name })).items[0]?.id as string)
})

test('AD-SHR-001 AD-SHR-002 AD-SHR-005 on a phone: the sharing card fits and access is given', async ({ page }) => {
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const ann = await person('ph-share')
  const name = `${unique('ph-box')}@admin.test`
  const box = await directory.createPrincipal({ kind: 'shared', name, emails: [name] })
  await hash(page, `accounts/${encodeURIComponent(box.id)}`)
  const card = page.getByRole('region', { name: 'Who can use this mailbox' })
  await card.getByLabel('Person or group (address)').fill(ann.name)
  await card.getByRole('button', { name: 'Save access' }).click()
  await expect(card.getByRole('row').filter({ hasText: ann.name })).toContainText('Can read, file and delete')
  await fits(page, 'sharing card')
  await card.getByRole('button', { name: `Change access for ${ann.name}` }).click()
  await expect(card.getByRole('heading', { name: `Change access for ${ann.name}` })).toBeVisible()
  await fits(page, 'sharing card, change form')
  expect(errors).toEqual([])
  await directory.deletePrincipal(box.id)
})

test('AD-ALI-001 AD-ALI-002 AD-ALI-004 on a phone: the aliases page fits, an alias is saved and deleted', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const alias = `${unique('phone-alias')}@admin.test`
  await hash(page, 'aliases')
  await heading(page)
  const form = page.getByRole('region', { name: 'Add or change an alias' })
  await form.getByLabel('Alias address').fill(alias)
  await form.getByLabel(/^Targets/).fill('first-target@admin.test, second-target-with-a-long-name@admin.test')
  await form.getByRole('button', { name: 'Save alias' }).click()
  const row = page.getByRole('table', { name: 'Aliases' }).getByRole('row').filter({ hasText: alias })
  await expect(row).toBeVisible()
  await fits(page, 'aliases')
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(row).toHaveCount(0)
  expect(errors).toEqual([])
})

test('AD-GRP-001 AD-GRP-004 AD-GRP-005 AD-GRP-006 AD-GRP-007 on a phone: the groups page and a group page fit; a member is added and removed', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const ann = await person('ph-member')
  const name = `${unique('ph-group')}@admin.test`
  await hash(page, 'groups')
  await heading(page)
  await fits(page, 'groups')
  const form = page.getByRole('region', { name: 'New group or list' })
  await form.getByLabel('Address').fill(name)
  await form.getByRole('button', { name: 'Create' }).click()
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
  await page.getByLabel('Add member by address').fill(ann.name)
  await page.getByRole('button', { name: 'Add member' }).click()
  await expect(page.getByRole('table', { name: 'Members' })).toContainText(ann.name)
  await fits(page, 'group page')
  await page.getByRole('button', { name: `Remove ${ann.name}` }).click()
  await expect(page.getByText('No members yet.')).toBeVisible()
  expect(errors).toEqual([])
  await directory.deletePrincipal((await directory.principals({ kind: 'group', search: name })).items[0]?.id as string)
})

test('AD-TEN-001 AD-TEN-002 AD-TEN-003 on a phone: the tenants page fits; a tenant is added and deleted', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const id = unique('ph').toLowerCase()
  await hash(page, 'tenants')
  await heading(page)
  const form = page.getByRole('region', { name: 'Add or rename a tenant' })
  await form.getByLabel('Tenant id').fill(id)
  await form.getByLabel('Name', { exact: true }).fill('Phone tenant with a rather long display name')
  await form.getByRole('button', { name: 'Save tenant' }).click()
  const row = page.getByRole('table', { name: 'Tenants' }).getByRole('row').filter({ hasText: id })
  await expect(row).toBeVisible()
  await expect(page.getByRole('table', { name: 'Tenants' })).toContainText(TENANT.id)
  await fits(page, 'tenants')
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(row).toHaveCount(0)
  expect(errors).toEqual([])
})
