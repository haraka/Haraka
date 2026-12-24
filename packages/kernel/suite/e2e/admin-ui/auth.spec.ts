import { expect, type Page, test } from '@playwright/test'
import { AuthClient } from '../../src/admin-ui/auth.ts'
import { cookieFetch } from '../../test/admin-ui/support/http.ts'
import { totpNow } from '../../test/admin-ui/support/totp.ts'
import { nav, newUser, OPERATOR, signIn, url, watchErrors, withFrozenClock } from './support.ts'

test('sign in, reload keeps the session, sign out', async ({ page }) => {
  const errors = watchErrors(page)
  await page.goto('/admin/')
  await page.getByLabel('Username or email').fill(OPERATOR.username)
  await page.getByLabel('Password').fill('not-the-password')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Wrong username')
  await page.getByLabel('Password').fill(OPERATOR.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
  // the CSRF token lives in memory only: storage holds the language the device remembers and nothing else
  expect(
    await page.evaluate(() =>
      [...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter(
        (k) => k !== 'haraka.language' && k !== 'haraka.defaultLanguage',
      ),
    ),
  ).toEqual([])
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  expect(errors).toEqual([])
})

test('an account with TOTP is asked for the code; a wrong code stays on the step', async ({ page }) => {
  const user = await newUser('totp-login')
  const f = cookieFetch(url())
  const auth = new AuthClient(`${url()}/auth`, f)
  await auth.login({ username: user.name, password: user.password })
  const { secret } = await auth.totpSetup()
  await withFrozenClock(async (at) => {
    await auth.totpConfirm(totpNow(secret, -1, at))

    await page.goto('/admin/')
    await page.getByLabel('Username or email').fill(user.name)
    await page.getByLabel('Password').fill(user.password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    const code = page.getByLabel('Authentication code')
    await expect(code).toBeFocused()
    await code.fill('000000')
    await page.getByRole('button', { name: 'Verify' }).click()
    await expect(page.getByRole('alert')).toContainText('Wrong')
    await code.fill('12')
    await page.getByRole('button', { name: 'Verify' }).click()
    await expect(page.getByRole('alert')).toContainText('six digits')
    await code.fill(totpNow(secret, 0, at))
    await code.press('Enter')
    await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  })
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await signIn(page, OPERATOR.username, OPERATOR.password)
})

test('Back on the TOTP step returns to the sign-in form', async ({ page }) => {
  const user = await newUser('totp-back')
  const auth = new AuthClient(`${url()}/auth`, cookieFetch(url()))
  await auth.login({ username: user.name, password: user.password })
  const { secret } = await auth.totpSetup()
  await withFrozenClock((at) => auth.totpConfirm(totpNow(secret, 0, at)))
  await page.goto('/admin/')
  await page.getByLabel('Username or email').fill(user.name)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Back' }).click()
  await expect(page.getByLabel('Username or email')).toBeVisible()
})

test('keyboard only: sign in with Tab and Enter', async ({ page }) => {
  await page.goto('/admin/')
  await expect(page.getByLabel('Username or email')).toBeFocused()
  await page.keyboard.type(OPERATOR.username)
  await page.keyboard.press('Tab')
  await page.keyboard.type(OPERATOR.password)
  await page.keyboard.press('Enter')
  // focus moves to the page heading on every view change, so Tab continues in the content
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Refresh' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByRole('link', { name: 'My account' })).toBeFocused()
  await nav(page).getByRole('link', { name: 'Domains' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeFocused()
})

const sessionCookie = async (page: Page) =>
  (await page.context().cookies()).find((c) => c.name === '__Host-haraka_session')

test('Keep me signed in is ticked by default and sets a 180-day cookie; unticked ends with the browser', async ({
  page,
}) => {
  const keep = page.getByLabel('Keep me signed in on this device')
  await page.goto('/admin/')
  await expect(keep).toBeChecked()
  await page.getByLabel('Username or email').fill(OPERATOR.username)
  await page.getByLabel('Password').fill(OPERATOR.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
  const kept = await sessionCookie(page)
  expect(kept?.expires).toBeGreaterThan(Date.now() / 1000 + 179 * 86_400)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()

  await expect(keep).toBeChecked()
  await keep.uncheck()
  await page.getByLabel('Username or email').fill(OPERATOR.username)
  await page.getByLabel('Password').fill(OPERATOR.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
  expect((await sessionCookie(page))?.expires).toBe(-1)
})

test('the choice made at the password step holds through the TOTP step', async ({ page }) => {
  const user = await newUser('totp-keep')
  const auth = new AuthClient(`${url()}/auth`, cookieFetch(url()))
  await auth.login({ username: user.name, password: user.password })
  const { secret } = await auth.totpSetup()
  await withFrozenClock(async (at) => {
    await auth.totpConfirm(totpNow(secret, -1, at))
    await page.goto('/admin/')
    await page.getByLabel('Keep me signed in on this device').uncheck()
    await page.getByLabel('Username or email').fill(user.name)
    await page.getByLabel('Password').fill(user.password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.getByLabel('Authentication code').fill(totpNow(secret, 0, at))
    await page.getByRole('button', { name: 'Verify' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  })
  expect((await sessionCookie(page))?.expires).toBe(-1)
})
