import { createHash, randomBytes } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, newUser, test } from './support.ts'
import {
  addPasskey,
  closedPrompt,
  stubbedOptions,
  origin,
  sessionCookie,
  virtualAuthenticator,
} from './passkey-support.ts'

test.use({ serviceWorkers: 'block' })

const CALLBACK = 'http://127.0.0.1:33418/callback'
const passkeyButton = (page: Page) => page.getByRole('button', { name: /^(Use a passkey|Utiliser une clé d’accès)$/ })

/** The server allows a few registrations per hour per source: one client per worker. */
let registered: Promise<string> | undefined

/** An authorization request of the registered client, on the `localhost` name WebAuthn needs. */
async function authorizeUrl(page: Page, lang: string): Promise<string> {
  registered ??= page.request
    .post(`${origin()}/oauth/register`, {
      data: { client_name: 'Assistant de test', redirect_uris: [CALLBACK], application_type: 'native' },
    })
    .then(async (res) => ((await res.json()) as { client_id: string }).client_id)
  const client_id = await registered
  const params = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: CALLBACK,
    code_challenge: createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url'),
    code_challenge_method: 'S256',
    resource: `${origin()}/mcp`,
    scope: 'mail:read',
    lang,
  })
  return `${origin()}/oauth/authorize?${params}`
}

test('A6: the OAuth sign-in page offers a passkey; with no name typed it signs in and shows the consent', async ({
  page,
  context,
}) => {
  const user = await newUser('h1oa')
  await virtualAuthenticator(context, page)
  await addPasskey(page, user, 'OAuth key')
  await page.goto(await authorizeUrl(page, 'en'))
  await expect(page.locator('.or')).toHaveText('or')
  const options = page.waitForResponse((r) => r.url().endsWith('/auth/webauthn/login/options'))
  await passkeyButton(page).click()
  expect((await options).request().postDataJSON()).toEqual({})
  await expect(page.getByRole('heading', { level: 1 })).toContainText('wants to use')
  await expect(page.getByText(`Signed in as ${user.username}.`)).toBeVisible()
  // the page has no "Keep me signed in": the session ends with the browser
  expect((await sessionCookie(context))?.expires).toBe(-1)
})

test('A6: on the OAuth page a typed name does not choose who signs in: the key does', async ({ page, context }) => {
  const owner = await newUser('h1oao')
  const other = await newUser('h1oat')
  await virtualAuthenticator(context, page)
  await addPasskey(page, owner, 'Owner key')
  await page.goto(await authorizeUrl(page, 'en'))
  await page.getByLabel('Email address').fill(other.username)
  const options = page.waitForResponse((r) => r.url().endsWith('/auth/webauthn/login/options'))
  await passkeyButton(page).click()
  expect((await options).request().postDataJSON()).toEqual({ username: other.username })
  await expect(page.getByText(`Signed in as ${owner.username}.`)).toBeVisible()
})

test('A6: on the OAuth page a key the server does not know shows the browser error and keeps the form', async ({
  page,
  context,
}) => {
  await virtualAuthenticator(context, page)
  await stubbedOptions(page)
  await page.goto(await authorizeUrl(page, 'en'))
  await passkeyButton(page).click()
  await expect(page.getByRole('alert')).not.toBeEmpty()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled()
  await expect(passkeyButton(page)).toBeEnabled()
})

test('A6: on the OAuth page a prompt closed with no choice says so, in French too', async ({ page }) => {
  await closedPrompt(page)
  await page.goto(await authorizeUrl(page, 'en'))
  await passkeyButton(page).click()
  await expect(page.getByRole('alert')).toHaveText('No passkey was chosen.')
  await page.goto(await authorizeUrl(page, 'fr-CA'))
  await expect(page.locator('.or')).toHaveText('ou')
  await passkeyButton(page).click()
  await expect(page.getByRole('alert')).toHaveText('Aucune clé d’accès n’a été choisie.')
})

test('A6: a browser without WebAuthn gets no passkey button on the OAuth page', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'PublicKeyCredential')
  })
  await page.goto(await authorizeUrl(page, 'en'))
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(page.locator('#pk')).toBeHidden()
  await expect(passkeyButton(page)).toBeHidden()
})
