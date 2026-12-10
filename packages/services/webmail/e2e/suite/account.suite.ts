import { base32Decode, hotp, totpStep } from '@haraka/auth'
import { type APIRequestContext, expect, type Page, request, test } from '@playwright/test'
import { OPERATOR } from './global-setup.ts'

interface User {
  readonly username: string
  readonly password: string
}

const base = () => process.env.WEBMAIL_SUITE_URL as string

/** A fresh account with no admin role, made through the admin API as the operator, so each test owns its password. */
async function newUser(prefix: string): Promise<User> {
  const api = await request.newContext({ baseURL: base() })
  try {
    const login = await api.post('/auth/login', { data: OPERATOR })
    const { csrfToken } = (await login.json()) as { csrfToken: string }
    // the session cookie is Secure, which the request context does not send to http://127.0.0.1
    const cookie = (login.headers()['set-cookie'] ?? '').split(';')[0] as string
    const username = `${prefix}${Date.now().toString(36)}@suite.test`
    const password = 'plain-user-password-1'
    const res = await api.post('/api/v1/directory/principals', {
      headers: { cookie, 'x-csrf-token': csrfToken },
      data: { name: username, emails: [username], password },
    })
    expect(res.status(), await res.text()).toBe(201)
    return { username, password }
  } finally {
    await api.dispose()
  }
}

/** The status of a JMAP session request with HTTP Basic, as a mail app signed in with this password would get. */
async function mailAppStatus(api: APIRequestContext, user: User, password: string): Promise<number> {
  const basic = Buffer.from(`${user.username}:${password}`).toString('base64')
  return (await api.get('/.well-known/jmap', { headers: { authorization: `Basic ${basic}` } })).status()
}

/**
 * Signs in to the webmail and follows the account menu to the user's own account settings in the admin UI. Returns
 * the requests the server refuses with 403 from then on, which a plain user's pages must not make.
 */
async function openAccount(page: Page, user: User, origin = base()): Promise<string[]> {
  const forbidden: string[] = []
  page.on('response', (r) => {
    if (r.status() === 403) forbidden.push(`${r.request().method()} ${r.url()}`)
  })
  await page.goto(`${origin}/webmail/`)
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await page.getByRole('button', { name: `Account ${user.username}` }).click()
  await page.getByRole('menuitem', { name: 'Account & security' }).click()
  await expect(page).toHaveURL(/\/admin\/#\/me$/)
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  return forbidden
}

/** The code an authenticator shows `offset` steps from now; s-auth refuses a code twice, so each use takes another step. */
const totpNow = (secret: string, offset: number) =>
  hotp(base32Decode(secret) as Uint8Array, totpStep(Date.now()) + offset)

test('a plain user reaches their own account settings from the webmail, and only those', async ({ page }) => {
  const user = await newUser('plain')
  const forbidden = await openAccount(page, user)
  await expect(page.getByLabel('Username or email')).toHaveCount(0)
  const nav = page.getByRole('navigation', { name: 'Sections' })
  expect(await nav.getByRole('link').allTextContents()).toEqual(['My account'])
  await page.getByRole('link', { name: 'Back to webmail' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await page.getByRole('button', { name: `Account ${user.username}` }).click()
  await expect(page.getByRole('menuitem', { name: 'Account & security' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Admin panel' })).toHaveCount(0)
  expect(forbidden).toEqual([])
})

test('password change keeps app passwords unless the box is checked', async ({ page }) => {
  const user = await newUser('password')
  const api = await request.newContext({ baseURL: base() })
  const forbidden = await openAccount(page, user)
  const apps = page.getByRole('region', { name: 'App passwords' })
  await apps.getByLabel('Label').fill('iPhone Mail')
  await apps.getByRole('button', { name: 'Create app password' }).click()
  const appPassword = ((await apps.locator('[data-secret]').textContent()) ?? '').trim()
  await apps.getByRole('button', { name: 'Done' }).click()
  expect(await mailAppStatus(api, user, appPassword)).toBe(200)

  const pw = page.getByRole('region', { name: 'Change password' })
  const change = async (from: string, to: string, revoke: boolean) => {
    await pw.getByLabel('Current password').fill(from)
    await pw.getByLabel('New password', { exact: true }).fill(to)
    await pw.getByLabel('Repeat new password').fill(to)
    await pw.getByRole('checkbox', { name: 'Also revoke app passwords (sign out mail apps)' }).setChecked(revoke)
    await pw.getByRole('button', { name: 'Change password' }).click()
  }
  await change(user.password, 'plain-user-password-2', false)
  await expect(page.getByRole('status').filter({ hasText: 'Password changed' })).toBeVisible()
  expect(await mailAppStatus(api, user, appPassword)).toBe(200)
  expect(await mailAppStatus(api, user, 'plain-user-password-2')).toBe(200)

  await change('plain-user-password-2', 'plain-user-password-3', true)
  await expect(
    page.getByRole('status').filter({ hasText: 'app passwords of this account were signed out' }),
  ).toBeVisible()
  await expect(apps.getByText('No app passwords.')).toBeVisible()
  expect(await mailAppStatus(api, user, appPassword)).toBe(401)
  expect(await mailAppStatus(api, user, 'plain-user-password-3')).toBe(200)
  expect(forbidden).toEqual([])
  await api.dispose()
})

test('create and revoke an app password', async ({ page }) => {
  const user = await newUser('apppw')
  const api = await request.newContext({ baseURL: base() })
  const forbidden = await openAccount(page, user)
  const apps = page.getByRole('region', { name: 'App passwords' })
  await apps.getByLabel('Label').fill('Thunderbird')
  await apps.getByRole('button', { name: 'Create app password' }).click()
  const appPassword = ((await apps.locator('[data-secret]').textContent()) ?? '').trim()
  await apps.getByRole('button', { name: 'Done' }).click()
  expect(await mailAppStatus(api, user, appPassword)).toBe(200)
  const row = apps.getByRole('row').filter({ hasText: 'Thunderbird' })
  await row.getByRole('button', { name: 'Revoke' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(apps.getByText('No app passwords.')).toBeVisible()
  expect(await mailAppStatus(api, user, appPassword)).toBe(401)
  expect(forbidden).toEqual([])
  await api.dispose()
})

test('enrol and remove two-step sign-in', async ({ page }) => {
  const user = await newUser('totp')
  const forbidden = await openAccount(page, user)
  const two = page.getByRole('region', { name: 'Two-step sign-in' })
  await two.getByRole('button', { name: 'Set up two-step sign-in' }).click()
  const key = ((await two.locator('[data-totp-secret]').textContent()) ?? '').trim()
  await two.getByLabel('Code from the app').fill(totpNow(key, -1))
  await two.getByRole('button', { name: 'Turn on' }).click()
  await expect(two.getByText('on', { exact: true })).toBeVisible()
  await two.getByLabel('Code to turn it off').fill(totpNow(key, 0))
  await two.getByRole('button', { name: 'Turn off' }).click()
  await expect(two.getByText('off', { exact: true })).toBeVisible()
  expect(forbidden).toEqual([])
})

// WebAuthn needs a domain as the relying party id: localhost, not 127.0.0.1. Chrome's virtual authenticator stands in
// for a platform authenticator.
test('add a passkey', async ({ page, context }) => {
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
  const forbidden = await openAccount(page, user, base().replace('127.0.0.1', 'localhost'))
  const card = page.getByRole('region', { name: 'Passkeys' })
  await card.getByLabel('Passkey label').fill('Virtual key')
  await card.getByRole('button', { name: 'Add a passkey' }).click()
  await expect(card.getByRole('table', { name: 'Passkeys' })).toContainText('Virtual key')
  expect(forbidden).toEqual([])
})

test('sign out everywhere ends the webmail session and the app passwords', async ({ page, browser }) => {
  const user = await newUser('everywhere')
  const api = await request.newContext({ baseURL: base() })
  const other = await (await browser.newContext()).newPage()
  await other.goto(`${base()}/webmail/`)
  await other.getByLabel('Email address').fill(user.username)
  await other.getByLabel('Password').fill(user.password)
  await other.getByRole('button', { name: 'Sign in' }).click()
  await expect(other.locator('.app[data-status=ready]')).toBeAttached()

  const forbidden = await openAccount(page, user)
  const apps = page.getByRole('region', { name: 'App passwords' })
  await apps.getByLabel('Label').fill('Phone')
  await apps.getByRole('button', { name: 'Create app password' }).click()
  const appPassword = ((await apps.locator('[data-secret]').textContent()) ?? '').trim()
  await apps.getByRole('button', { name: 'Done' }).click()
  const card = page.getByRole('region', { name: 'Sign out everywhere' })
  await card.getByRole('button', { name: 'Sign out everywhere' }).click()
  await card.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByLabel('Username or email')).toBeVisible()
  expect(await mailAppStatus(api, user, appPassword)).toBe(401)
  await other.reload()
  await expect(other.getByLabel('Email address')).toBeVisible()
  await other.context().close()
  expect(forbidden).toEqual([])
  await api.dispose()
})
