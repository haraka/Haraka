import { SIGN_IN_HINT } from '../../../src/auth/web/sign-in-hint.ts'
import { useFake } from './fake.ts'
import { expect, test } from './kit.ts'

useFake()

async function submit(page: import('@playwright/test').Page, user = 'alice@example.com', password = 'alice-password') {
  await page.getByLabel('Email address').fill(user)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

test('WM-LGN-008: a 429 from the sign-in says there were too many attempts, and the form stays', async ({
  page,
  problems,
}) => {
  problems.allow.push(/\/auth\/login/)
  await page.route('**/auth/login', (route) => route.fulfill({ status: 429, body: '{}' }))
  await page.goto('/webmail/')
  await submit(page)
  await expect(page.getByRole('alert')).toHaveText(`Too many attempts; try again later. ${SIGN_IN_HINT}`)
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await expect(page.getByLabel('Email address')).toHaveValue('alice@example.com')
})

test('WM-LGN-009: an unexpected status from the sign-in is named in the message', async ({ page, problems }) => {
  problems.allow.push(/\/auth\/login/)
  await page.route('**/auth/login', (route) => route.fulfill({ status: 500, body: 'boom' }))
  await page.goto('/webmail/')
  await submit(page)
  await expect(page.getByRole('alert')).toHaveText(`Sign-in failed (500). ${SIGN_IN_HINT}`)
})

test('WM-LGN-010: a session probe that fails shows why the webmail could not start, and starting again works', async ({
  page,
  problems,
}) => {
  problems.allow.push(/\/auth\/session/)
  await page.route('**/auth/session', (route) => route.fulfill({ status: 503, body: '' }))
  await page.goto('/webmail/')
  await expect(page.locator('#app')).toHaveText('The webmail could not start: The sign-in service answered 503')
  await page.unroute('**/auth/session')
  await page.evaluate(() => dispatchEvent(new Event('online')))
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
})

test('WM-LGN-017: the sign-in form has the fields of the inventory and a passkey button, and no reset or language control', async ({
  page,
}) => {
  await page.goto('/webmail/')
  const form = page.locator('form.login-card')
  await expect(form.locator('input, select, button')).toHaveCount(5)
  await expect(form.getByRole('button')).toHaveCount(2)
  await expect(form.getByRole('button', { name: 'Use a passkey' })).toBeVisible()
  await expect(form.getByText(/forgot|reset/i)).toHaveCount(0)
  await expect(page.getByRole('link')).toHaveCount(0)
  await expect(page.locator('select')).toHaveCount(0)
})
