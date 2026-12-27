import { fitsPhone } from '../../webmail/phone.ts'
import { useFake } from './fake.ts'
import { evidence, expect, test } from './kit.ts'

useFake()

test('WM-LGN-001: on a phone the sign-in form fits the screen and its fields do not make iOS zoom in', async ({
  page,
}, info) => {
  await page.goto('/webmail/')
  const form = page.locator('form.login-card')
  await expect(form.getByLabel('Email address')).toBeVisible()
  await fitsPhone(page, info, 'sign-in', [])
  await expect(form.getByLabel('Keep me signed in on this device')).toBeInViewport({ ratio: 1 })
  await expect(form.getByRole('button', { name: 'Sign in' })).toBeInViewport({ ratio: 1 })
})

test('WM-LGN-001: on a phone every control of the sign-in form is at least 44 px tall', async ({ page }) => {
  test.fail(
    true,
    "BUG w1-shell-04: the sign-in fields and button are 36 px tall on a phone, the app's own tap size is 44",
  )
  await page.goto('/webmail/')
  const form = page.locator('form.login-card')
  await expect(form.getByLabel('Email address')).toBeVisible()
  await evidence(page, 'w1-shell-04')
  for (const control of [
    form.getByLabel('Email address'),
    form.getByLabel('Password'),
    form.getByRole('button', { name: 'Sign in' }),
  ]) {
    const box = await control.boundingBox()
    expect(box?.height, `${control}`).toBeGreaterThanOrEqual(44)
  }
})

test('WM-LGN-003: on a phone a refused sign-in keeps the whole message on screen', async ({ page, problems }) => {
  problems.allow.push(/\/auth\/login/, /console: Failed to load resource.*401/)
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill('alice@example.com')
  await page.getByLabel('Password').fill('nope')
  await page.getByRole('button', { name: 'Sign in' }).tap()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Wrong username or password')
  await expect(alert).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the page grew sideways').toBe(
    true,
  )
})
