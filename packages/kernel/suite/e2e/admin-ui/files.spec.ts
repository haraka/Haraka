import { expect, test } from '@playwright/test'
import { OPERATOR, operatorApi, signIn, unique, watchErrors } from './support.ts'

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
