import { useFake } from './fake.ts'
import { evidence, expect, listRows, test } from './kit.ts'

useFake()

test('WM-LGN-001: the sign-in form has the logo, the title, the subtitle, the fields and a focused email field', async ({
  page,
}) => {
  await page.goto('/webmail/')
  const form = page.locator('form.login-card')
  await expect(form.getByRole('heading', { level: 1 })).toHaveText('Haraka Webmail')
  await expect(form.getByText('Sign in to your mailbox')).toBeVisible()
  await expect(form.locator('img.login-logo')).toBeVisible()
  expect(await form.locator('img.login-logo').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
  const email = form.getByLabel('Email address')
  await expect(email).toHaveAttribute('type', 'email')
  await expect(email).toBeFocused()
  await expect(form.getByLabel('Password')).toHaveAttribute('type', 'password')
  await expect(form.getByLabel('Keep me signed in on this device')).toBeChecked()
  await expect(form.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page).toHaveTitle(/Haraka Webmail/)
})

test('WM-LGN-002: the button reads Signing in… and is disabled while the server answers, then the inbox shows with nothing kept on the device', async ({
  page,
  context,
}) => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/auth/login', async (route) => {
    await held
    await route.continue()
  })
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill('alice@example.com')
  await page.getByLabel('Password').fill('alice-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  const busy = page.getByRole('button', { name: 'Signing in…' })
  await expect(busy).toBeDisabled()
  release()
  await expect(listRows(page).first()).toBeVisible()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  expect(await page.evaluate(() => Object.keys(localStorage).length + Object.keys(sessionStorage).length)).toBe(0)
  expect(await page.evaluate(() => document.cookie)).toBe('')
  const cookies = await context.cookies()
  expect(cookies.length).toBeGreaterThan(0)
  expect(cookies.every((c) => c.httpOnly)).toBe(true)
})

test('WM-LGN-004: the code field that appears for a second factor is a numeric one-time-code field and required', async ({
  page,
  problems,
}) => {
  problems.allow.push(/\/auth\/login/, /console: Failed to load resource.*40[13]/)
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill('carol@example.org')
  await page.getByLabel('Password').fill('carol-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText('Enter the code from your authenticator app')
  const code = page.getByLabel('Authentication code')
  await expect(code).toHaveAttribute('inputmode', 'numeric')
  await expect(code).toHaveAttribute('autocomplete', 'one-time-code')
  await expect(code).toHaveAttribute('required', '')
})

test('WM-LGN-004: the code field is focused when it appears, so the code can be typed at once', async ({
  page,
  problems,
}) => {
  test.fail(true, 'BUG w1-shell-03: the authentication code field is not focused when the sign-in asks for the code')
  problems.allow.push(/\/auth\/login/, /console: Failed to load resource.*40[13]/)
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill('carol@example.org')
  await page.getByLabel('Password').fill('carol-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Authentication code')).toBeVisible()
  await evidence(page, 'w1-shell-03')
  await expect(page.getByLabel('Authentication code')).toBeFocused({ timeout: 2000 })
})
