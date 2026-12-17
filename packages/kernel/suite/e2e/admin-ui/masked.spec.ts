import { expect, test } from '@playwright/test'
import { newUser, OPERATOR, operatorApi, signIn, unique, url, watchErrors } from './support.ts'

test.beforeEach(async ({ page }) => signIn(page, OPERATOR.username, OPERATOR.password))

test("an account's masked addresses: listed, disabled and enabled again", async ({ page }) => {
  const errors = watchErrors(page)
  const user = await newUser('masked')
  const res = await fetch(`${url()}/__test/masked`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ principal: user.id, description: 'Newsletter' }),
  })
  const { email } = (await res.json()) as { email: string }
  await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
  const card = page.getByRole('region', { name: 'Masked addresses' })
  const row = card.locator(`tr[data-masked="${email}"]`)
  await expect(row).toContainText('Newsletter')
  await expect(row).toContainText('enabled')
  await expect(row).toContainText('never')
  await page.screenshot({ path: '/tmp/v4-masked/admin-account.png', fullPage: true })
  await row.getByRole('button', { name: 'Disable' }).click()
  await expect(row).toContainText('disabled')
  const { directory } = await operatorApi()
  expect((await directory.masked(user.id))[0]?.state).toBe('disabled')
  await row.getByRole('button', { name: 'Enable' }).click()
  await expect(row).toContainText('enabled')
  expect(errors).toEqual([])
})

test("a domain's masked address setting", async ({ page }) => {
  const errors = watchErrors(page)
  const domain = `${unique('masked')}.test`
  const { directory } = await operatorApi()
  await directory.putDomain({ name: domain, tenant: null, kind: 'local', separators: '+-' })
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'Masked addresses' })
  const choice = card.getByLabel('Masked addresses here')
  await expect(choice).toHaveValue('default')
  await choice.selectOption('allowed')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).maskedEmail).toBe(true)
  await page.screenshot({ path: '/tmp/v4-masked/admin-domain.png', fullPage: true })
  await choice.selectOption('refused')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).maskedEmail).toBe(false)
  await choice.selectOption('default')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).maskedEmail).toBeUndefined()
  // the other settings of the domain stay
  expect((await directory.domain(domain)).separators).toBe('+-')
  expect(errors).toEqual([])
})
