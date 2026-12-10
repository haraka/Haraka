import { expect, test } from '@playwright/test'
import { OPERATOR, operatorApi, signIn, unique, watchErrors } from './support.ts'

test('a public mailing list links its homepage, which renders with a subscribe form', async ({ page }) => {
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const name = `${unique('home')}@admin.test`
  await directory.createPrincipal({ kind: 'list', name, emails: [name], displayName: 'Home List' })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.getByRole('link', { name: 'Groups & lists' }).click()
  await page.getByRole('link', { name }).click()
  await page.getByRole('button', { name: 'Make it a mailing list' }).click()
  const homepage = page.getByRole('link', { name: /\/lists\/.*\/$/ })
  await expect(page.getByRole('button', { name: 'Save' })).toBeVisible()
  await expect(homepage).toHaveCount(0)
  await page.getByRole('checkbox', { name: 'Archive posts' }).check()
  await page.getByRole('combobox', { name: 'Web archive' }).selectOption('public')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(homepage).toHaveAttribute('href', new RegExp(`/lists/${name}/$`))

  await page.goto(`/lists/${name}/`)
  await expect(page.getByRole('heading', { level: 1, name: 'Home List' })).toBeVisible()
  await page.getByLabel('Your address').fill('reader@else.test')
  await page.getByRole('button', { name: 'Subscribe' }).click()
  await expect(page.getByText('a confirmation request is on its way')).toBeVisible()
  expect(errors).toEqual([])
})
