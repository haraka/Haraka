import { fakeTest as test, expect } from './fixtures.ts'
import { login } from '../../webmail/support.ts'

test('WM-VAC-002: a server without vacation support says so and shows no form', async ({ page, startFake }) => {
  const fake = await startFake({ jmap: { vacation: false } })
  await page.goto(`${fake.url}/webmail/`)
  await page.getByLabel('Email address').fill('alice@example.com')
  await page.getByLabel('Password').fill('alice-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await page.goto(`${fake.url}/webmail/#/settings/vacation`)
  await expect(page.getByText('This server does not offer a vacation response.')).toBeVisible()
  await expect(page.getByRole('form', { name: 'Vacation response' })).toHaveCount(0)
  void login
})
