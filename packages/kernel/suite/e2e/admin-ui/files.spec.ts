import { expect, test } from '@playwright/test'
import { OPERATOR, operatorApi, signIn, TENANT_ADMIN, unique, USER, watchErrors } from './support.ts'

test.beforeEach(async ({ page }) => signIn(page, OPERATOR.username, OPERATOR.password))

test("a domain's files setting: on by default, switched off and on again", async ({ page }) => {
  const errors = watchErrors(page)
  const domain = `${unique('files')}.test`
  const { directory } = await operatorApi()
  await directory.putDomain({ name: domain, tenant: null, kind: 'local', bookingPages: false })
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'Files', exact: true })
  const allowed = card.getByLabel('File storage for accounts of this domain')
  await expect(allowed).toBeChecked()
  await allowed.uncheck()
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).files).toBe(false)
  await expect(allowed).not.toBeChecked()
  await expect(page.getByRole('status')).toBeEmpty({ timeout: 10_000 })
  await allowed.check()
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).files).toBeUndefined()
  // the other settings of the domain stay
  expect((await directory.domain(domain)).bookingPages).toBe(false)
  expect(errors).toEqual([])
})

test('a relay domain has no files setting', async ({ page }) => {
  const domain = `${unique('relay')}.test`
  const { directory } = await operatorApi()
  await directory.putDomain({ name: domain, tenant: null, kind: 'relay' })
  await page.goto(`/admin/#/domains/${domain}`)
  await expect(page.getByRole('heading', { name: domain })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Files', exact: true })).toHaveCount(0)
})

test("an account's page shows what it uses of its storage quota", async ({ page }) => {
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const name = `${unique('usage')}@admin.test`
  const quota = { storage: 2 * 1024 ** 3, messages: null, mailboxes: null }
  const { id } = await directory.createPrincipal({ name, emails: [name], password: 'user-password-1', quota })
  await page.goto(`/admin/#/accounts/${id}`)
  const card = page.getByRole('region', { name: 'Storage', exact: true })
  await expect(card).toContainText('Used0 B of 2 GB')
  await expect(card).toContainText('Mail0 B, 0 messages')
  await expect(card).toContainText('Files0 B, 0 items of 1,000,000')
  expect(errors).toEqual([])
})

test("a tenant admin sees the usage of its tenant's account", async ({ browser }) => {
  const page = await (await browser.newContext()).newPage()
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const worker = (await directory.principals({ search: USER.username })).items[0]
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await page.goto(`/admin/#/accounts/${worker?.id}`)
  await expect(page.getByRole('region', { name: 'Storage', exact: true })).toContainText('Used')
  expect(errors).toEqual([])
  await page.context().close()
})

test('the dashboard lists the store jobs', async ({ page }) => {
  const errors = watchErrors(page)
  await page.goto('/admin/#/dashboard')
  const card = page.getByRole('region', { name: 'Storage', exact: true })
  await expect(card.getByRole('listitem').filter({ hasText: 'Blob cleanup' })).toBeVisible()
  await expect(card.getByRole('listitem').filter({ hasText: 'Trash sweep' })).toBeVisible()
  expect(errors).toEqual([])
})

test('My account shows the WebDAV address of its files', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage()
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const worker = (await directory.principals({ search: USER.username })).items[0]
  await signIn(page, USER.username, USER.password)
  await page.goto('/admin/#/me')
  const card = page.getByRole('region', { name: 'Files', exact: true })
  await expect(card).toContainText(
    `${new URL(page.url()).origin}/dav/files/${encodeURIComponent(worker?.account as string)}/`,
  )
  await expect(card.getByRole('button', { name: 'Copy the WebDAV address' })).toBeVisible()
  expect(errors).toEqual([])
  await page.context().close()
})
