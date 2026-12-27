import type { Page } from '@playwright/test'
import { clientsOf, expect, newUser, OPERATOR, signIn, startExtra, test } from './support.ts'

const signInButton = (page: Page) => page.getByRole('button', { name: 'Sign in', exact: true })
const WRONG = 'Wrong username, password or code.'

async function trySignIn(page: Page, username: string, password: string) {
  await page.getByLabel('Username or email').fill(username)
  await page.getByLabel('Password').fill(password)
  await signInButton(page).click()
}

test('AD-AUTH-001: a wrong password says so, with the hint, and keeps the form; Signing in… shows while busy', async ({
  page,
  watch,
}) => {
  watch.allow(/status of 401/)
  await page.goto('/admin/')
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  await page.route('**/auth/login', async (route) => {
    await gate
    await route.continue()
  })
  await page.getByLabel('Username or email').fill(OPERATOR.username)
  await page.getByLabel('Password').fill('not-the-password')
  await signInButton(page).click()
  await expect(page.getByRole('button', { name: 'Signing in…' })).toBeDisabled()
  release()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText(WRONG)
  await expect(alert).toContainText('Check your password')
  await expect(page.getByLabel('Username or email')).toHaveValue(OPERATOR.username)
  await expect(signInButton(page)).toBeEnabled()
})

test('AD-AUTH-014: a disabled account cannot sign in; enabled again it can', async ({ page, watch }) => {
  watch.allow(/status of 401/)
  const user = await newUser('disabled')
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/accounts/${user.id}`)
  await page.getByRole('button', { name: 'Disable account' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Disabled ${user.name}` })).toBeVisible()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await trySignIn(page, user.name, user.password)
  await expect(page.getByRole('alert')).toContainText(WRONG)
  await expect(page.getByRole('alert')).not.toContainText(/disabled/i)

  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/accounts/${user.id}`)
  await page.getByRole('button', { name: 'Enable account' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Enabled ${user.name}` })).toBeVisible()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await page.goto('/admin/#/me')
  await trySignIn(page, user.name, user.password)
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
})

test('AD-AUTH-015: an app password is no web sign-in: the form says wrong credentials, the API says app passwords cannot be used', async ({
  page,
  watch,
}) => {
  watch.allow(/status of 40[13]/)
  const user = await newUser('apppw')
  const { directory } = await clientsOf(OPERATOR)
  const created = await directory.createAppPassword(user.id, { label: 'Phone' })
  await page.goto('/admin/')
  await trySignIn(page, user.name, created.secret)
  await expect(page.getByRole('alert')).toContainText(WRONG)
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0)
  // the account password still works
  await page.goto('/admin/#/me')
  await trySignIn(page, user.name, user.password)
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  // as HTTP Basic against the admin API, the refusal names the reason
  const basic = `Basic ${Buffer.from(`${user.name}:${created.secret}`).toString('base64')}`
  const api = await page.request.get('/api/v1/me', { headers: { authorization: basic }, failOnStatusCode: false })
  expect(api.status()).toBe(403)
  expect((await api.json()).type).toBe('app-password-not-allowed')
})

test('AD-AUTH-002: the username field has focus, both fields are required and carry autocomplete hints, nothing is sent empty', async ({
  page,
}) => {
  await page.goto('/admin/')
  const username = page.getByLabel('Username or email')
  const password = page.getByLabel('Password')
  await expect(username).toBeFocused()
  await expect(username).toHaveAttribute('autocomplete', 'username')
  await expect(password).toHaveAttribute('autocomplete', 'current-password')
  await expect(password).toHaveAttribute('type', 'password')
  await expect(username).toHaveAttribute('required', '')
  await expect(password).toHaveAttribute('required', '')
  let sent = 0
  await page.route('**/auth/login', (route) => {
    sent++
    return route.continue()
  })
  await signInButton(page).click()
  expect(await username.evaluate((e: HTMLInputElement) => e.validity.valueMissing)).toBe(true)
  expect(sent).toBe(0)
  await username.fill(OPERATOR.username)
  await signInButton(page).click()
  await expect(password).toBeFocused()
  expect(sent).toBe(0)
})

test.describe('banning', () => {
  test('AD-AUTH-012: too many wrong passwords from one address ban it, and the Bans page lists it', async ({
    browser,
    watch,
  }) => {
    watch.allow(/status of 4(01|29)/)
    // loopback is never banned by default: this server counts every address, and trusts X-Forwarded-For from loopback
    const bare = await startExtra({
      extra: {
        ban: { main: { ip_threshold: 4, allowlist: [], account_threshold: 1000 } },
        http: { main: { trusted_proxies: ['127.0.0.1/32'] } },
      },
    })
    try {
      const attacker = await browser.newContext({
        baseURL: bare.url,
        extraHTTPHeaders: { 'x-forwarded-for': '198.51.100.77' },
      })
      const page = await attacker.newPage()
      await page.goto('/admin/')
      for (let i = 0; i < 4; i++) {
        await trySignIn(page, OPERATOR.username, `wrong-password-${i}`)
        await expect(page.getByRole('alert')).toContainText(WRONG)
      }
      await trySignIn(page, OPERATOR.username, OPERATOR.password)
      await expect(page.getByRole('alert')).toContainText('Too many attempts. Wait a few minutes and try again.')
      await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0)

      const operator = await browser.newContext({ baseURL: bare.url })
      const op = await operator.newPage()
      await signIn(op, OPERATOR.username, OPERATOR.password)
      await op.goto('/admin/#/bans')
      await expect(op.getByRole('row').filter({ hasText: '198.51.100.77' })).toBeVisible()
      await attacker.close()
      await operator.close()
    } finally {
      await bare.close()
    }
  })

  test('AD-AUTH-013: a locked account refuses the right password like a wrong one, until an operator unlocks it', async ({
    browser,
    watch,
  }) => {
    watch.allow(/status of 401/)
    const bare = await startExtra({ extra: { ban: { main: { account_threshold: 3, ip_threshold: 1000 } } } })
    try {
      const context = await browser.newContext({ baseURL: bare.url })
      const page = await context.newPage()
      const op = await clientsOf(OPERATOR, bare.url)
      const name = `locked${Date.now().toString(36)}@admin.test`
      await op.directory.createPrincipal({ name, emails: [name], password: 'locked-password-1' })
      await page.goto('/admin/')
      for (let i = 0; i < 3; i++) {
        await trySignIn(page, name, `wrong-password-${i}`)
        await expect(page.getByRole('alert')).toContainText(WRONG)
      }
      await trySignIn(page, name, 'locked-password-1')
      await expect(page.getByRole('alert')).toContainText(WRONG)
      await expect(page.getByRole('alert')).not.toContainText(/lock|too many/i)
      await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0)

      await op.bans.unlock(name)
      await trySignIn(page, name, 'locked-password-1')
      await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
      await context.close()
    } finally {
      await bare.close()
    }
  })
})
