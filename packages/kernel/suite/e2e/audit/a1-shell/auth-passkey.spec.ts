import type { BrowserContext, Page } from '@playwright/test'
import { expect, newUser, test, url } from './support.ts'

// WebAuthn needs a domain as the relying party id: `localhost`, not 127.0.0.1.
const base = () => url().replace('127.0.0.1', 'localhost')
const signInButton = (page: Page) => page.getByRole('button', { name: 'Sign in', exact: true })
const passkeyButton = (page: Page) => page.getByRole('button', { name: 'Sign in with a passkey' })

async function virtualAuthenticator(context: BrowserContext, page: Page): Promise<string> {
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  return authenticatorId
}

async function addPasskey(page: Page, user: { name: string; password: string }, label: string) {
  await page.goto(`${base()}/admin/`)
  await page.getByLabel('Username or email').fill(user.name)
  await page.getByLabel('Password').fill(user.password)
  await signInButton(page).click()
  const card = page.getByRole('region', { name: 'Passkeys' })
  await card.getByLabel('Passkey label').fill(label)
  await card.getByRole('button', { name: 'Add a passkey' }).click()
  await expect(card.getByRole('table', { name: 'Passkeys' })).toContainText(label)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
}

test('AD-AUTH-008: with the username typed, the passkey button signs in; the server asks for no particular key', async ({
  page,
  context,
}) => {
  const user = await newUser('pk-name')
  await virtualAuthenticator(context, page)
  await addPasskey(page, user, 'Named key')
  const options = page.waitForResponse((r) => r.url().endsWith('/auth/webauthn/login/options'))
  await page.getByLabel('Username or email').fill(user.name)
  await passkeyButton(page).click()
  // the server never answers an allow-list for a name: it would tell which accounts have passkeys
  expect((await (await options).json()).allowCredentials).toEqual([])
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  await expect(page.locator('.topbar .who')).toHaveAttribute('title', user.name)
})

test('AD-AUTH-008: the name typed does not choose who signs in: the key does', async ({ page, context }) => {
  const owner = await newUser('pk-owner')
  const other = await newUser('pk-other')
  await virtualAuthenticator(context, page)
  await addPasskey(page, owner, 'Owner key')
  await page.getByLabel('Username or email').fill(other.name)
  await passkeyButton(page).click()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  await expect(page.locator('.topbar .who')).toHaveAttribute('title', owner.name)
})

test("AD-AUTH-009: no passkey to offer: the browser's own error shows and the form stays", async ({
  page,
  context,
}) => {
  await virtualAuthenticator(context, page)
  await page.goto(`${base()}/admin/`)
  await passkeyButton(page).click()
  const alert = page.getByRole('alert')
  await expect(alert).toBeVisible()
  await expect(alert).not.toBeEmpty()
  await expect(page.getByLabel('Username or email')).toBeVisible()
  await expect(signInButton(page)).toBeEnabled()
  await expect(passkeyButton(page)).toBeEnabled()
})

test('AD-AUTH-009: a prompt answered with no passkey says "No passkey was chosen."', async ({ page }) => {
  // the prompt itself is the browser's: this stands in for a person closing it without choosing
  await page.addInitScript(() => {
    navigator.credentials.get = async () => null
  })
  await page.goto(`${base()}/admin/`)
  await passkeyButton(page).click()
  await expect(page.getByRole('alert')).toHaveText('No passkey was chosen.')
  await expect(signInButton(page)).toBeVisible()
})

test('AD-AUTH-010: a browser without WebAuthn gets no passkey button and no "or" divider', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'PublicKeyCredential')
  })
  await page.goto('/admin/')
  await expect(signInButton(page)).toBeVisible()
  await expect(passkeyButton(page)).toHaveCount(0)
  await expect(page.locator('.login-divider')).toHaveCount(0)
  await expect(page.getByLabel('Username or email')).toBeFocused()
})

test('AD-AUTH-003: the choice not to keep the sign-in also holds for a passkey sign-in', async ({ page, context }) => {
  const user = await newUser('pk-keep')
  await virtualAuthenticator(context, page)
  await addPasskey(page, user, 'Keep key')
  const cookie = async () => (await context.cookies()).find((c) => c.name === '__Host-haraka_session')
  await page.getByLabel('Keep me signed in on this device').uncheck()
  await passkeyButton(page).click()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  expect((await cookie())?.expires).toBe(-1)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByLabel('Keep me signed in on this device')).toBeChecked()
  await passkeyButton(page).click()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  expect((await cookie())?.expires).toBeGreaterThan(Date.now() / 1000 + 179 * 86_400)
})
