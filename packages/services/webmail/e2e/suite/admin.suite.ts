import { expect, type Page, test } from '@playwright/test'
import { ALICE, OPERATOR } from './global-setup.ts'

/** Signs in and opens the account menu once the app has asked the admin API for the roles. */
async function accountMenu(page: Page, who: { username: string; password: string }): Promise<void> {
  const roles = page.waitForResponse((r) => r.url().endsWith('/api/v1/me'))
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await roles
  await page.getByRole('button', { name: `Account ${who.username}` }).click()
  await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeVisible()
}

test('an operator opens the admin panel from the account menu, signed in, and comes back', async ({ page }) => {
  await accountMenu(page, OPERATOR)
  await expect(page.getByRole('menuitem', { name: 'Account & security' })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Admin panel' }).click()
  await expect(page).toHaveURL(/\/admin\/(#.*)?$/)
  await expect(
    page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Dashboard' }),
  ).toBeVisible()
  await expect(page.getByLabel('Password')).toHaveCount(0)
  await page.getByRole('link', { name: 'Back to webmail' }).click()
  await expect(page).toHaveURL(/\/webmail\/$/)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
})

test('an ordinary user has no admin link', async ({ page }) => {
  await accountMenu(page, ALICE)
  await expect(page.getByRole('menuitem', { name: 'Admin panel' })).toHaveCount(0)
})
