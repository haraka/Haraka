import type { BrowserContext, Page } from '@playwright/test'
import { expect, serverUrl, test, type User } from './support.ts'

/** WebAuthn needs a domain as the relying party id: `localhost`, not 127.0.0.1. */
export const origin = (): string => serverUrl().replace('127.0.0.1', 'localhost')

export const SESSION_COOKIE = '__Host-haraka_session'
const DAY = 86_400

export async function virtualAuthenticator(context: BrowserContext, page: Page): Promise<void> {
  test.skip(
    context.browser()?.browserType().name() === 'webkit',
    'WebKit has no virtual authenticator to answer the prompt',
  )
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
}

/** Registers a passkey for `user` on the admin UI's account page, then signs out of it. */
export async function addPasskey(page: Page, user: User, label: string): Promise<void> {
  await page.goto(`${origin()}/admin/`)
  await page.getByLabel('Username or email').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const card = page.getByRole('region', { name: 'Passkeys' })
  await card.getByLabel('Passkey label').fill(label)
  await card.getByRole('button', { name: 'Add a passkey' }).click()
  await expect(card.getByRole('table', { name: 'Passkeys' })).toContainText(label)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByLabel('Username or email')).toBeVisible()
}

export async function sessionCookie(context: BrowserContext) {
  return (await context.cookies()).find((c) => c.name === SESSION_COOKIE)
}

/** True when the cookie outlives the browser by about the 180 days of "Keep me signed in". */
export const isRemembered = (c: { expires: number } | undefined): boolean =>
  c !== undefined && c.expires > Date.now() / 1000 + 179 * DAY

/**
 * The server's challenge budget (30 a minute for the whole address) is shared by every test: a test that never reaches
 * the server's login answers the options itself.
 */
export async function stubbedOptions(page: Page): Promise<void> {
  await page.route('**/auth/webauthn/login/options', (route) =>
    route.fulfill({
      json: {
        challenge: 'AAAA',
        rpId: 'localhost',
        timeout: 1000,
        userVerification: 'preferred',
        allowCredentials: [],
      },
    }),
  )
}

/** A prompt the person closes with no choice. */
export async function closedPrompt(page: Page): Promise<void> {
  await stubbedOptions(page)
  await page.addInitScript(() => {
    Object.defineProperty(CredentialsContainer.prototype, 'get', {
      value: async () => null,
      configurable: true,
      writable: true,
    })
  })
}
