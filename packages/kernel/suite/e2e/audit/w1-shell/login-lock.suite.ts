import { SIGN_IN_HINT } from '../../../src/auth/web/sign-in-hint.ts'
import { expect, test } from './kit.ts'
import { ALICE, BOB, useSuite } from './suite.ts'

const suite = useSuite()

const login = (user: { username: string; password: string }, password = user.password) =>
  fetch(`${suite.base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: user.username, password, remember: false }),
  })

test('WM-LGN-008: on the real server many wrong passwords lock the account, which then refuses even the right one as a wrong password', async ({
  page,
  problems,
}) => {
  problems.allow.push(/\/auth\/login/, /console: Failed to load resource.*401/)
  // a few mistakes are forgiven, and a right password clears them
  for (let i = 0; i < 3; i++) expect((await login(ALICE, `wrong${i}`)).status).toBe(401)
  expect((await login(ALICE)).status).toBe(200)
  // many in a row lock the account: the right password is then refused too, as a wrong one
  for (let i = 0; i < 45; i++) expect((await login(ALICE, `wrong${i}`)).status).toBe(401)
  expect((await login(ALICE)).status).toBe(401)
  // the lock answers as a wrong password: the page says so, with the hint that names the pause
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText(`Wrong username or password. ${SIGN_IN_HINT}`)
  // another account is not affected
  expect((await login(BOB)).status).toBe(200)
})
