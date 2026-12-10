import { expect, test } from '@playwright/test'
import { newUser, url } from './support.ts'

// WebAuthn needs a domain as the relying party id, so this test uses `localhost` instead of 127.0.0.1. Chrome's
// virtual authenticator (DevTools protocol) stands in for a platform authenticator with user verification.
test('passkey: add one, sign in with it without a password, remove it', async ({ page, context }) => {
  const user = await newUser('passkey')
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  const base = url().replace('127.0.0.1', 'localhost')
  await page.goto(`${base}/admin/`)
  await page.getByLabel('Username or email').fill(user.name)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const card = page.getByRole('region', { name: 'Passkeys' })
  await expect(card.getByText('No passkeys.')).toBeVisible()
  await card.getByLabel('Passkey label').fill('Virtual key')
  await card.getByRole('button', { name: 'Add a passkey' }).click()
  await expect(card.getByRole('table', { name: 'Passkeys' })).toContainText('Virtual key')
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()

  // discoverable: no username typed
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  await expect(card.getByRole('row').filter({ hasText: 'Virtual key' })).not.toContainText('never')
  const row = card.getByRole('row').filter({ hasText: 'Virtual key' })
  await row.getByRole('button', { name: 'Remove' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(card.getByText('No passkeys.')).toBeVisible()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await page.getByLabel('Username or email').fill(user.name)
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
})
