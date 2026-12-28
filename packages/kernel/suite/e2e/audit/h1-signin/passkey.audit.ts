import { expect, newUser, test } from './support.ts'
import { fitsPhone } from '../../webmail/phone.ts'
import {
  addPasskey,
  closedPrompt,
  stubbedOptions,
  isRemembered,
  origin,
  sessionCookie,
  virtualAuthenticator,
} from './passkey-support.ts'

test.use({ serviceWorkers: 'block' })

const passkeyButton = (page: import('@playwright/test').Page) => page.getByRole('button', { name: 'Use a passkey' })
const ready = (page: import('@playwright/test').Page) => expect(page.locator('.app[data-status=ready]')).toBeAttached()

test('A6: the webmail form offers a passkey beside the password, with "Keep me signed in" ticked', async ({ page }) => {
  await page.goto(`${origin()}/webmail/`)
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(passkeyButton(page)).toBeEnabled()
  await expect(page.locator('.login-divider')).toHaveText('or')
  await expect(page.getByLabel('Keep me signed in on this device')).toBeChecked()
})

test('A6: on a phone the form with the passkey button fits the screen and each control is big enough to tap', async ({
  page,
  isMobile,
}, info) => {
  test.skip(!isMobile, 'phone layout')
  await page.goto(`${origin()}/webmail/`)
  await fitsPhone(page, info, 'sign-in', [
    page.getByRole('button', { name: 'Sign in', exact: true }),
    passkeyButton(page),
  ])
})

test('A6: with no name typed, the passkey button signs in as the key owner and keeps the sign-in', async ({
  page,
  context,
}) => {
  const user = await newUser('h1pk')
  await virtualAuthenticator(context, page)
  await addPasskey(page, user, 'Webmail key')
  await page.goto(`${origin()}/webmail/`)
  const options = page.waitForResponse((r) => r.url().endsWith('/auth/webauthn/login/options'))
  await passkeyButton(page).click()
  expect((await options).request().postDataJSON()).toEqual({})
  await ready(page)
  await page.getByRole('button', { name: /^Account / }).click()
  await expect(page.getByRole('menuitem', { name: user.username })).toBeVisible()
  expect(isRemembered(await sessionCookie(context))).toBe(true)
})

test('A6: with a name typed, the server still asks for no particular key; the key decides who signs in', async ({
  page,
  context,
}) => {
  const owner = await newUser('h1pko')
  const other = await newUser('h1pkt')
  await virtualAuthenticator(context, page)
  await addPasskey(page, owner, 'Owner key')
  await page.goto(`${origin()}/webmail/`)
  await page.getByLabel('Email address').fill(other.username)
  const options = page.waitForResponse((r) => r.url().endsWith('/auth/webauthn/login/options'))
  await passkeyButton(page).click()
  const response = await options
  expect(response.request().postDataJSON()).toEqual({ username: other.username })
  expect((await response.json()).allowCredentials).toEqual([])
  await ready(page)
  await page.getByRole('button', { name: /^Account / }).click()
  await expect(page.getByRole('menuitem', { name: owner.username })).toBeVisible()
})

test('A6: "Keep me signed in" unticked also holds for a passkey sign-in', async ({ page, context }) => {
  const user = await newUser('h1pkk')
  await virtualAuthenticator(context, page)
  await addPasskey(page, user, 'Keep key')
  await page.goto(`${origin()}/webmail/`)
  await page.getByLabel('Keep me signed in on this device').uncheck()
  await passkeyButton(page).click()
  await ready(page)
  expect((await sessionCookie(context))?.expires).toBe(-1)
})

test('A6: with no passkey to offer the browser error shows and the form stays usable', async ({ page, context }) => {
  await virtualAuthenticator(context, page)
  await stubbedOptions(page)
  await page.goto(`${origin()}/webmail/`)
  await passkeyButton(page).click()
  const alert = page.getByRole('alert')
  await expect(alert).toBeVisible()
  await expect(alert).not.toBeEmpty()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled()
  await expect(passkeyButton(page)).toBeEnabled()
})

test('A6: a prompt closed with no choice says "No passkey was chosen."', async ({ page }) => {
  await closedPrompt(page)
  await page.goto(`${origin()}/webmail/`)
  await passkeyButton(page).click()
  await expect(page.getByRole('alert')).toHaveText('No passkey was chosen.')
})

test('A6: a browser without WebAuthn gets no passkey button and no divider', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'PublicKeyCredential')
  })
  await page.goto(`${origin()}/webmail/`)
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(passkeyButton(page)).toHaveCount(0)
  await expect(page.locator('.login-divider')).toHaveCount(0)
  await expect(page.getByLabel('Email address')).toBeFocused()
})

test.describe('in French', () => {
  test.use({ locale: 'fr-CA' })

  test('A6: the passkey button, the divider and the empty-prompt message are in French', async ({ page }) => {
    await closedPrompt(page)
    await page.goto(`${origin()}/webmail/`)
    await expect(page.locator('.login-divider')).toHaveText('ou')
    await page.getByRole('button', { name: 'Utiliser une clé d’accès' }).click()
    await expect(page.getByRole('alert')).toHaveText('Aucune clé d’accès n’a été choisie.')
  })
})
