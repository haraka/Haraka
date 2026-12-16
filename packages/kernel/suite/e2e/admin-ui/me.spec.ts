import { expect, test } from '@playwright/test'
import { totpNow } from '../../test/admin-ui/support/totp.ts'
import { newUser, operatorApi, signIn, watchErrors, withFrozenClock } from './support.ts'

test('self-service: app password, TOTP enrol and disable, password change', async ({ page }) => {
  const errors = watchErrors(page)
  const user = await newUser('self')
  await signIn(page, user.name, user.password)
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()

  // app password: the secret is shown once
  const apps = page.getByRole('region', { name: 'App passwords' })
  await apps.getByLabel('Label').fill('Thunderbird')
  await apps.getByRole('button', { name: 'Create app password' }).click()
  const secret = (await apps.locator('[data-secret]').textContent()) ?? ''
  expect(secret.length).toBeGreaterThan(10)
  await apps.getByRole('button', { name: 'Done' }).click()
  await page.reload()
  await expect(apps.getByRole('row').filter({ hasText: 'Thunderbird' })).toBeVisible()
  await expect(page.getByText(secret)).toHaveCount(0)
  const row = apps.getByRole('row').filter({ hasText: 'Thunderbird' })
  await row.getByRole('button', { name: 'Revoke' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(apps.getByText('No app passwords.')).toBeVisible()

  // TOTP: the QR code is drawn locally; the key is shown for typing
  const two = page.getByRole('region', { name: 'Two-step sign-in' })
  await two.getByRole('button', { name: 'Set up two-step sign-in' }).click()
  await expect(two.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible()
  const key = ((await two.locator('[data-totp-secret]').textContent()) ?? '').trim()
  expect(key).toMatch(/^[A-Z2-7]{32}$/)
  await two.getByLabel('Code from the app').fill('000000')
  await two.getByRole('button', { name: 'Turn on' }).click()
  await expect(two.getByRole('alert')).toContainText('Wrong')
  await withFrozenClock(async (at) => {
    await two.getByLabel('Code from the app').fill(totpNow(key, -1, at))
    await two.getByRole('button', { name: 'Turn on' }).click()
    await expect(two.getByText('on', { exact: true })).toBeVisible()
    await two.getByLabel('Code to turn it off').fill(totpNow(key, 0, at))
    await two.getByRole('button', { name: 'Turn off' }).click()
    await expect(two.getByText('off', { exact: true })).toBeVisible()
  })

  // password change: a wrong current password is refused; the new one signs in
  const pw = page.getByRole('region', { name: 'Change password' })
  await pw.getByLabel('Current password').fill('wrong-password')
  await pw.getByLabel('New password', { exact: true }).fill('changed-password')
  await pw.getByLabel('Repeat new password').fill('changed-password')
  await pw.getByRole('button', { name: 'Change password' }).click()
  await expect(pw.getByRole('alert')).toContainText('Wrong')
  await pw.getByLabel('Current password').fill(user.password)
  await pw.getByLabel('New password', { exact: true }).fill('changed-password')
  await pw.getByLabel('Repeat new password').fill('changed-password')
  await pw.getByRole('button', { name: 'Change password' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Password changed' })).toBeVisible()
  // the session continues under the new cookie and CSRF token
  await apps.getByLabel('Label').fill('after change')
  await apps.getByRole('button', { name: 'Create app password' }).click()
  await expect(apps.locator('[data-secret]')).toBeVisible()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await signIn(page, user.name, 'changed-password')
  expect(errors).toEqual([])
})

test('a change past 5 minutes after sign-in asks for the password again', async ({ page }) => {
  const errors = watchErrors(page)
  const user = await newUser('reauth')
  await signIn(page, user.name, user.password)
  const two = page.getByRole('region', { name: 'Two-step sign-in' })
  await withFrozenClock(
    async () => {
      await two.getByRole('button', { name: 'Set up two-step sign-in' }).click()
      const dialog = page.getByRole('dialog', { name: 'Confirm your password' })
      await dialog.getByLabel('Password').fill('wrong-password')
      await dialog.getByRole('button', { name: 'Confirm' }).click()
      await expect(dialog.getByRole('alert')).toContainText('Wrong')
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(two.getByRole('alert')).toContainText('Cancelled')
      await two.getByRole('button', { name: 'Set up two-step sign-in' }).click()
      await dialog.getByLabel('Password').fill(user.password)
      await dialog.getByRole('button', { name: 'Confirm' }).click()
      await expect(dialog).toBeHidden()
      await expect(two.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible()
    },
    Date.now() + 6 * 60_000,
  )
  expect(errors).toEqual([])
})

test('password change: app passwords stay unless the box is checked', async ({ page }) => {
  const errors = watchErrors(page)
  const user = await newUser('revoke')
  const { directory } = await operatorApi()
  const appPasswords = async () => (await directory.credentials(user.id)).filter((c) => c.kind === 'app-password')
  await signIn(page, user.name, user.password)
  const apps = page.getByRole('region', { name: 'App passwords' })
  const create = async (label: string) => {
    await apps.getByLabel('Label').fill(label)
    await apps.getByRole('button', { name: 'Create app password' }).click()
    await apps.getByRole('button', { name: 'Done' }).click()
  }
  const pw = page.getByRole('region', { name: 'Change password' })
  const revoke = pw.getByRole('checkbox', { name: 'Also revoke app passwords (sign out mail apps)' })
  const change = async (from: string, to: string) => {
    await pw.getByLabel('Current password').fill(from)
    await pw.getByLabel('New password', { exact: true }).fill(to)
    await pw.getByLabel('Repeat new password').fill(to)
    await pw.getByRole('button', { name: 'Change password' }).click()
  }

  await create('iPhone')
  await expect(revoke).not.toBeChecked()
  await expect(pw).toContainText('1 app password')
  await change(user.password, 'changed-password-1')
  await expect(page.getByRole('status').filter({ hasText: 'Password changed' })).toBeVisible()
  await expect(apps.getByRole('row').filter({ hasText: 'iPhone' })).toBeVisible()
  expect(await appPasswords()).toHaveLength(1)

  await create('iPad')
  await expect(pw).toContainText('2 app passwords')
  await revoke.check()
  await change('changed-password-1', 'changed-password-2')
  await expect(
    page.getByRole('status').filter({ hasText: 'app passwords of this account were signed out' }),
  ).toBeVisible()
  await expect(apps.getByText('No app passwords.')).toBeVisible()
  await expect(pw).toContainText('0 app passwords')
  await expect(revoke).not.toBeChecked()
  expect(await appPasswords()).toEqual([])
  expect(errors).toEqual([])
})
