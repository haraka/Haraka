import type { Page } from '@playwright/test'
import {
  createAppPassword,
  expect,
  mailAppStatus,
  newUser,
  OPERATOR,
  signIn,
  suiteUrl,
  test,
  totpNow,
  type User,
  webSession,
} from './support.ts'

test.use({ serviceWorkers: 'block' })

/** Signs in to the webmail and opens the account page of the admin UI, which shares the session. */
async function openAccount(page: Page, user: User): Promise<void> {
  await signIn(page, user)
  await page.goto('/admin/#/me')
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Passkeys' })).toBeVisible()
}

const status = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text })

test('WM-SEC-031: the account page names the user, their addresses and, for an operator, the roles', async ({
  page,
  browser,
}) => {
  const user = await newUser('adm')
  await openAccount(page, user)
  const main = page.locator('main')
  await expect(main.getByText('Username', { exact: true })).toBeVisible()
  await expect(main.getByText('Addresses', { exact: true })).toBeVisible()
  await expect(main.getByText(user.username, { exact: true })).toHaveCount(2)
  await expect(main.getByText('Roles', { exact: true })).toHaveCount(0)

  const operator = await (await browser.newContext({ serviceWorkers: 'block', baseURL: suiteUrl() })).newPage()
  await openAccount(operator, OPERATOR)
  await expect(operator.locator('main').getByText('Roles', { exact: true })).toBeVisible()
  await expect(operator.locator('main').getByText('operator', { exact: true })).toBeVisible()
  await operator.context().close()
})

test('WM-SEC-033: the Files card shows the WebDAV address of the account and copies it', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'clipboard permissions are Chromium only')
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const user = await newUser('adm')
  await openAccount(page, user)
  const card = page.getByRole('region', { name: 'Files' })
  const address = card.getByText(/\/dav\/files\//)
  await expect(address).toHaveText(new RegExp(`^${suiteUrl().replace(/[.]/g, '\\.')}/dav/files/[A-Za-z0-9_-]+/$`))
  const shown = ((await address.textContent()) ?? '').trim()
  await card.getByRole('button', { name: /^Copy .*WebDAV address/ }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shown)
  // the address answers as the user's own files
  const secret = await createAppPassword(user, 'WebDAV')
  const basic = Buffer.from(`${user.username}:${secret}`).toString('base64')
  const dav = await fetch(shown, { method: 'PROPFIND', headers: { authorization: `Basic ${basic}`, depth: '0' } })
  expect(dav.status).toBe(207)
})

const pw = (page: Page) => page.getByRole('region', { name: 'Change password' })
async function change(page: Page, from: string, to: string, repeat = to): Promise<void> {
  await pw(page).getByLabel('Current password').fill(from)
  await pw(page).getByLabel('New password', { exact: true }).fill(to)
  await pw(page).getByLabel('Repeat new password').fill(repeat)
  await pw(page).getByRole('button', { name: 'Change password' }).click()
}

test('WM-SEC-034: changing the password keeps this session, ends the others and the new password signs in', async ({
  page,
}) => {
  const user = await newUser('adm')
  const other = await webSession(user)
  await openAccount(page, user)
  await change(page, user.password, 'brand-new-password-1')
  await expect(status(page, 'Password changed. Other sessions of this account were signed out.')).toBeVisible()
  const live = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join('; ')
  expect((await fetch(`${suiteUrl()}/auth/session`, { headers: { cookie: live } })).status).toBe(200)
  expect((await fetch(`${suiteUrl()}/auth/session`, { headers: { cookie: other.cookie } })).status).toBe(401)
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  await expect(webSession({ ...user, password: 'brand-new-password-1' })).resolves.toBeDefined()
  await expect(webSession(user)).rejects.toThrow(/login 401/)
})

test('WM-SEC-035: a wrong current password is refused and nothing changes', async ({ page, watch }) => {
  watch.allow(/\/auth\/password 40[13]/)
  const user = await newUser('adm')
  await openAccount(page, user)
  await change(page, 'not-my-password', 'brand-new-password-1')
  await expect(pw(page).getByRole('alert')).toContainText('Wrong')
  await expect(status(page, 'Password changed')).toHaveCount(0)
  await expect(webSession(user)).resolves.toBeDefined()
  await expect(webSession({ ...user, password: 'brand-new-password-1' })).rejects.toThrow(/login 401/)
})

test('WM-SEC-036: a short or mismatched new password is refused on the page before any request', async ({ page }) => {
  const user = await newUser('adm')
  await openAccount(page, user)
  const sent: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/auth/password')) sent.push(r.url())
  })
  await change(page, user.password, 'short')
  await expect(pw(page).getByRole('alert')).toHaveText('The password needs at least 8 characters.')
  await change(page, user.password, 'long-enough-password', 'something-else-entirely')
  await expect(pw(page).getByRole('alert')).toHaveText('The two passwords differ.')
  expect(sent).toEqual([])
})

const two = (page: Page) => page.getByRole('region', { name: 'Two-step sign-in' })

test('WM-SEC-038: setting up two-step sign-in shows a local QR code, the key with a copy button, the code field and the buttons', async ({
  page,
}) => {
  const user = await newUser('adm')
  await openAccount(page, user)
  await expect(two(page).getByText('off', { exact: true })).toBeVisible()
  await two(page).getByRole('button', { name: 'Set up two-step sign-in' }).click()
  const qr = two(page).getByRole('img', { name: 'QR code for your authenticator app' })
  await expect(qr).toBeVisible()
  expect(await qr.evaluate((e) => e.tagName.toLowerCase())).toBe('svg')
  await expect(two(page).locator('[data-totp-secret]')).toHaveText(/^[A-Z2-7]{32}$/)
  await expect(two(page).getByRole('button', { name: /^Copy .*authenticator key/ })).toBeVisible()
  await expect(two(page).getByLabel('Code from the app')).toBeVisible()
  await expect(two(page).getByRole('button', { name: 'Turn on' })).toBeVisible()
  await expect(two(page).getByRole('button', { name: 'Cancel' })).toBeVisible()
})

test('WM-SEC-039: a wrong code and a short code are refused with their own messages', async ({ page, watch }) => {
  watch.allow(/\/auth\/totp\/confirm 40[013]/)
  const user = await newUser('adm')
  await openAccount(page, user)
  await two(page).getByRole('button', { name: 'Set up two-step sign-in' }).click()
  await two(page).getByLabel('Code from the app').fill('000000')
  await two(page).getByRole('button', { name: 'Turn on' }).click()
  await expect(two(page).getByRole('alert')).toContainText('Wrong')
  await two(page).getByLabel('Code from the app').fill('12')
  await two(page).getByRole('button', { name: 'Turn on' }).click()
  await expect(two(page).getByRole('alert')).toHaveText('Enter the six digits your app shows.')
  await expect(two(page).getByText('off', { exact: true })).toBeVisible()
})

test('WM-SEC-040: Cancel during set-up returns to the Set up button and leaves two-step sign-in off', async ({
  page,
}) => {
  const user = await newUser('adm')
  await openAccount(page, user)
  await two(page).getByRole('button', { name: 'Set up two-step sign-in' }).click()
  await expect(two(page).locator('[data-totp-secret]')).toBeVisible()
  await two(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(two(page).getByRole('button', { name: 'Set up two-step sign-in' })).toBeVisible()
  await expect(two(page).locator('[data-totp-secret]')).toHaveCount(0)
  await page.reload()
  await expect(two(page).getByText('off', { exact: true })).toBeVisible()
  // the password alone still signs in
  await expect(webSession(user)).resolves.toBeDefined()
})

test('WM-SEC-041: two-step sign-in turns on and off with its toasts, and while on a password alone no longer serves a mail app', async ({
  page,
}) => {
  const user = await newUser('adm')
  const appPassword = await createAppPassword(user, 'Mail app')
  await openAccount(page, user)
  await two(page).getByRole('button', { name: 'Set up two-step sign-in' }).click()
  const key = ((await two(page).locator('[data-totp-secret]').textContent()) ?? '').trim()
  await two(page).getByLabel('Code from the app').fill(totpNow(key, 0))
  await two(page).getByRole('button', { name: 'Turn on' }).click()
  await expect(status(page, 'Two-step sign-in is on')).toBeVisible()
  await expect(two(page).getByText('on', { exact: true })).toBeVisible()
  expect(await mailAppStatus(user, user.password), 'the account password for a mail app').toBe(401)
  expect(await mailAppStatus(user, appPassword), 'an app password').toBe(200)
  await two(page).getByLabel('Code to turn it off').fill(totpNow(key, 1))
  await two(page).getByRole('button', { name: 'Turn off' }).click()
  await expect(status(page, 'Two-step sign-in is off')).toBeVisible()
  await expect(two(page).getByText('off', { exact: true })).toBeVisible()
  expect(await mailAppStatus(user, user.password)).toBe(200)
})

const passkeys = (page: Page) => page.getByRole('region', { name: 'Passkeys' })

/** Chrome's virtual authenticator stands in for a platform authenticator with user verification. */
async function virtualAuthenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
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

// WebAuthn needs a domain as the relying party id: localhost, not 127.0.0.1
const localhost = () => suiteUrl().replace('127.0.0.1', 'localhost')

async function adminSignIn(page: Page, user: User, keep = true): Promise<void> {
  await page.goto(`${localhost()}/admin/`)
  await page.getByLabel('Username or email').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  if (!keep) await page.getByLabel('Keep me signed in').uncheck()
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
}

test('WM-SEC-043: adding a passkey says so and lists it with its label, date and never used', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'the virtual authenticator is Chromium only')
  const user = await newUser('adm')
  await virtualAuthenticator(page)
  await adminSignIn(page, user)
  await passkeys(page).getByLabel('Passkey label').fill('Virtual key')
  await passkeys(page).getByRole('button', { name: 'Add a passkey' }).click()
  await expect(status(page, 'Added passkey Virtual key')).toBeVisible()
  const table = passkeys(page).getByRole('table', { name: 'Passkeys' })
  await expect(table.getByRole('columnheader')).toHaveText(['Label', 'Added', 'Last used', 'Actions'])
  const row = table.getByRole('row').filter({ hasText: 'Virtual key' })
  await expect(row.getByRole('rowheader')).toHaveText('Virtual key')
  await expect(row.getByRole('cell').nth(0)).toHaveText(/\d/)
  await expect(row.getByRole('cell').nth(1)).toHaveText('never')
})

test('WM-SEC-044: with no passkeys the card says so, and an empty label becomes "passkey"', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'the virtual authenticator is Chromium only')
  const user = await newUser('adm')
  await virtualAuthenticator(page)
  await adminSignIn(page, user)
  await expect(passkeys(page).getByText('No passkeys.')).toBeVisible()
  await passkeys(page).getByRole('button', { name: 'Add a passkey' }).click()
  await expect(status(page, 'Added passkey passkey')).toBeVisible()
  await expect(passkeys(page).getByRole('table', { name: 'Passkeys' }).getByRole('row').nth(1)).toContainText('passkey')
  await expect(passkeys(page).getByText('No passkeys.')).toHaveCount(0)
})

test('WM-SEC-045: removing a passkey asks, says so and empties the list', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'the virtual authenticator is Chromium only')
  const user = await newUser('adm')
  await virtualAuthenticator(page)
  await adminSignIn(page, user)
  await passkeys(page).getByLabel('Passkey label').fill('Old key')
  await passkeys(page).getByRole('button', { name: 'Add a passkey' }).click()
  const row = passkeys(page).getByRole('row').filter({ hasText: 'Old key' })
  await row.getByRole('button', { name: 'Remove' }).click()
  await expect(row).toContainText('Remove passkey Old key?')
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(status(page, 'Removed passkey Old key')).toBeVisible()
  await expect(row).toHaveCount(0)
  await expect(passkeys(page).getByText('No passkeys.')).toBeVisible()
})

test('WM-SEC-046: a browser without passkeys sees a sentence instead of the add form', async ({ page }) => {
  const user = await newUser('adm')
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'PublicKeyCredential')
  })
  await openAccount(page, user)
  await expect(passkeys(page).getByText('This browser does not support passkeys.')).toBeVisible()
  await expect(passkeys(page).getByRole('button', { name: 'Add a passkey' })).toHaveCount(0)
})

test('WM-SEC-047: signing in with a passkey, typed username or not, updates Last used and takes the keep-signed-in choice', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'the virtual authenticator is Chromium only')
  const user = await newUser('adm')
  await virtualAuthenticator(page)
  await adminSignIn(page, user)
  await passkeys(page).getByLabel('Passkey label').fill('Daily')
  await passkeys(page).getByRole('button', { name: 'Add a passkey' }).click()
  await expect(status(page, 'Added passkey Daily')).toBeVisible()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()

  // a typed username, the box ticked: a cookie that lasts
  await page.getByLabel('Username or email').fill(user.username)
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  const kept = (await page.context().cookies()).find((c) => c.name === '__Host-haraka_session')
  expect(kept?.expires ?? 0).toBeGreaterThan(Date.now() / 1000 + 179 * 86_400)
  await expect(passkeys(page).getByRole('row').filter({ hasText: 'Daily' })).not.toContainText('never')
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()

  // no username, the box unticked: a session cookie
  await page.getByLabel('Keep me signed in').uncheck()
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  const plain = (await page.context().cookies()).find((c) => c.name === '__Host-haraka_session')
  expect(plain?.expires).toBe(-1)
})

test('WM-SEC-048: creating an app password shows the secret once, serves HTTP Basic, and lists label, protocols and use; WM-SEC-051: revoking it says so and ends its access', async ({
  page,
}) => {
  const user = await newUser('adm')
  await openAccount(page, user)
  const apps = page.getByRole('region', { name: 'App passwords' })
  await apps.getByLabel('Label').fill('iPhone Mail')
  await apps.getByRole('button', { name: 'Create app password' }).click()
  const secret = ((await apps.locator('[data-secret]').textContent()) ?? '').trim()
  expect(secret.length).toBeGreaterThan(10)
  await expect(apps.getByRole('button', { name: /^Copy .*app password/ })).toBeVisible()
  await apps.getByRole('button', { name: 'Done' }).click()
  await expect(apps.locator('[data-secret]')).toHaveCount(0)
  expect(await mailAppStatus(user, secret)).toBe(200)
  await page.reload()
  const row = apps.getByRole('row').filter({ hasText: 'iPhone Mail' })
  await expect(apps.getByRole('columnheader')).toHaveText(['Label', 'Protocols', 'Created', 'Last used', 'Actions'])
  await expect(row.getByRole('rowheader')).toHaveText('iPhone Mail')
  await expect(row.getByRole('cell').nth(0)).toHaveText('all')
  await expect(row.getByRole('cell').nth(1)).toHaveText(/\d{4}/)
  await expect(row.getByRole('cell').nth(2)).not.toHaveText('never')
  await row.getByRole('button', { name: 'Revoke' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(status(page, 'Revoked iPhone Mail')).toBeVisible()
  await expect(apps.getByText('No app passwords.')).toBeVisible()
  expect(await mailAppStatus(user, secret)).toBe(401)
})

test('WM-SEC-049: an app password limited to IMAP lists as imap and is refused for HTTP Basic on JMAP', async ({
  page,
}) => {
  const user = await newUser('adm')
  await openAccount(page, user)
  const apps = page.getByRole('region', { name: 'App passwords' })
  await apps.getByLabel('Label').fill('Imap only')
  await apps.getByRole('checkbox', { name: 'IMAP' }).check()
  await apps.getByRole('button', { name: 'Create app password' }).click()
  const secret = ((await apps.locator('[data-secret]').textContent()) ?? '').trim()
  await apps.getByRole('button', { name: 'Done' }).click()
  await expect(apps.getByRole('row').filter({ hasText: 'Imap only' }).getByRole('cell').nth(0)).toHaveText('imap')
  expect(await mailAppStatus(user, secret)).toBe(401)
  // the same on the other side of the scope: one limited to HTTP serves JMAP
  await apps.getByLabel('Label').fill('Http only')
  await apps.getByRole('checkbox', { name: 'HTTP' }).check()
  await apps.getByRole('button', { name: 'Create app password' }).click()
  const http = ((await apps.locator('[data-secret]').textContent()) ?? '').trim()
  await apps.getByRole('button', { name: 'Done' }).click()
  expect(await mailAppStatus(user, http)).toBe(200)
})

test('WM-SEC-053: Back to webmail returns to the webmail and each view change puts the focus on the page heading', async ({
  page,
}) => {
  await signIn(page, OPERATOR)
  await page.goto('/admin/#/me')
  const title = page.locator('#page-title')
  await expect(title).toHaveText('My account')
  await expect(title).toBeFocused()
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Accounts', exact: true }).click()
  await expect(title).toHaveText('Accounts')
  await expect(title).toBeFocused()
  await page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('link', { name: 'My account', exact: true })
    .click()
  await expect(title).toHaveText('My account')
  await expect(title).toBeFocused()
  await page.getByRole('link', { name: 'Back to webmail' }).click()
  await expect(page).toHaveURL(/\/webmail\/$/)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
})

test('WM-SEC-032: the language chosen on the account page is kept on the account, so another device follows', async ({
  page,
  browser,
}) => {
  const user = await newUser('adm')
  await openAccount(page, user)
  const card = page.getByRole('region', { name: 'Language' })
  await expect(card).not.toContainText('kept on this device only')
  await card.getByLabel('Language').selectOption('fr-CA')
  await expect(page.locator('#page-title')).toHaveText('Mon compte')
  await expect(page.getByRole('region', { name: 'Langue' })).not.toContainText('conservé sur cet appareil seulement')

  const other = await (
    await browser.newContext({ serviceWorkers: 'block', baseURL: suiteUrl(), locale: 'en-US' })
  ).newPage()
  await signIn(other, user)
  await expect(other.locator('html')).toHaveAttribute('lang', 'fr-CA')
  await other.getByRole('button', { name: `Compte ${user.username}` }).click()
  await expect(other.getByRole('menuitem', { name: 'Paramètres' })).toBeVisible()
  await other.context().close()
})
