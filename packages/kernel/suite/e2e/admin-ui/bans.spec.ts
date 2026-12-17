import { expect, test } from '@playwright/test'
import { newUser, OPERATOR, signIn, url } from './support.ts'

test('ban and unban an address and a range', async ({ page }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.getByRole('link', { name: 'Bans' }).click()
  const form = page.getByRole('region', { name: 'Ban an address' })
  await form.getByLabel('Address or CIDR range').fill('999.1.1.1')
  await form.getByRole('button', { name: 'Ban' }).click()
  await expect(form.getByRole('alert')).toContainText('IPv4 or IPv6')
  for (const [target, duration] of [
    ['203.0.113.9', '2h'],
    ['2001:db8:1::/48', '1d'],
  ] as const) {
    await form.getByLabel('Address or CIDR range').fill(target)
    await form.getByLabel('Duration').fill(duration)
    await form.getByLabel('Reason').fill('e2e')
    await form.getByRole('button', { name: 'Ban' }).click()
    await expect(page.getByRole('table', { name: 'Active bans' })).toContainText(target)
  }
  const row = page.getByRole('row').filter({ hasText: '203.0.113.9' })
  await expect(row).toContainText('in 2 h')
  await row.getByRole('button', { name: 'Unban' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('table', { name: 'Active bans' })).not.toContainText('203.0.113.9')
  const range = page.getByRole('row').filter({ hasText: '2001:db8:1::/48' })
  await range.getByRole('button', { name: 'Unban' }).click()
  await range.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('No active bans.')).toBeVisible()
})

test('a locked account is unlocked from the Bans page', async ({ page }) => {
  const user = await newUser('locked')
  const attempt = (password: string) =>
    fetch(`${url()}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: user.name, password }),
    })
  // ban.ini account_threshold (30) failures from one source lock the account there; the right password is then refused
  // exactly like a wrong one, so the lock does not tell a guesser it found the password
  for (let i = 0; i < 30; i++) await attempt('wrong-password')
  expect((await attempt(user.password)).status).toBe(401)

  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.getByRole('link', { name: 'Bans' }).click()
  const form = page.getByRole('region', { name: 'Unlock an account' })
  await form.getByLabel('Username').fill('never-locked@admin.test')
  await form.getByRole('button', { name: 'Unlock' }).click()
  await expect(form.getByRole('alert')).toContainText('Not found')
  await form.getByLabel('Username').fill(user.name)
  await form.getByRole('button', { name: 'Unlock' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Unlocked ${user.name}` })).toBeVisible()
  expect((await attempt(user.password)).status).toBe(200)
})
