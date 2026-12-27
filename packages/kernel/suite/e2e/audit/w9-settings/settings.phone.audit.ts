import { fitsPhone } from '../../webmail/phone.ts'
import { connectApp, evidence, expect, newUser, signIn, test } from './support.ts'

test.use({ serviceWorkers: 'block' })

test('WM-SEC-001: the sign-in form fits the phone, light and dark, with no field iOS zooms in on', async ({
  page,
}, info) => {
  await page.goto('/webmail/')
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await fitsPhone(page, info, 'sign-in', [])
  await expect(page.getByLabel('Email address')).toBeVisible()
  await expect(page.getByLabel('Keep me signed in on this device')).toBeVisible()
})

test('WM-SEC-001: the Sign in button is at least 44 px high on a phone', async ({ page }) => {
  test.fail(
    true,
    'BUG w9-settings-02: the Sign in button is 36 px high on a phone, under the 44 px the other phone screens keep',
  )
  await page.goto('/webmail/')
  const button = page.getByRole('button', { name: 'Sign in', exact: true })
  await expect(button).toBeVisible()
  await evidence(page, `w9-settings-02-${test.info().project.name}`)
  expect((await button.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44)
})

test('WM-SEC-004: on a phone a wrong password is said in full and stays in view', async ({ page, watch }) => {
  watch.allow(/auth\/login 401/)
  const user = await newUser('ph')
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password', { exact: true }).fill('not-the-password')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Wrong username or password.')
  await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 })
})

test('WM-SET-011: on a phone every tab shows and none scrolls the page sideways', async ({ page }) => {
  await signIn(page, await newUser('ph'), '#/settings')
  const tabs = page.locator('.settings-tabs')
  const buttons = await tabs.getByRole('button').all()
  expect(buttons.length).toBeGreaterThanOrEqual(13)
  for (const button of buttons) await expect(button).toBeInViewport({ ratio: 1 })
  const names = await tabs.getByRole('button').allInnerTexts()
  for (const name of names.filter((n) => !n.startsWith('←'))) {
    await tabs.getByRole('button', { name, exact: true }).click()
    await expect(tabs.locator('button.current')).toHaveText(name)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    expect(overflow, `${name}: sideways scroll`).toBeLessThanOrEqual(0)
  }
})

test('WM-APP-003: on a phone a connected app card and its Disconnect button fit', async ({ page }, info) => {
  const user = await newUser('ph')
  await connectApp(user, 'Phone Helper With A Fairly Long Name', ['mail:read', 'calendar:read'])
  await signIn(page, user, '#/settings/apps')
  const app = page.getByRole('listitem', { name: 'Phone Helper With A Fairly Long Name' })
  await expect(app).toBeVisible()
  await fitsPhone(page, info, 'connected-apps', [app.getByRole('button', { name: 'Disconnect' })])
})

test('WM-SEC-027: on a phone the Sign out everywhere page fits and its button is easy to tap', async ({
  page,
}, info) => {
  await signIn(page, await newUser('ph'), '#/settings/sessions')
  const button = page.locator('.settings-body').getByRole('button', { name: 'Sign out everywhere' })
  await expect(button).toBeVisible()
  await fitsPhone(page, info, 'sign-out-everywhere', [button])
})

test('WM-SEC-022: on a phone the account menu stays inside the screen', async ({ page }) => {
  const user = await newUser('ph')
  await signIn(page, user)
  await page.getByRole('button', { name: `Account ${user.username}` }).click()
  const menu = page.getByRole('menu', { name: 'Account' })
  await expect(menu).toBeVisible()
  await expect(menu).toBeInViewport({ ratio: 1 })
  for (const name of ['Settings', 'Sign out'])
    await expect(menu.getByRole('menuitem', { name })).toBeInViewport({ ratio: 1 })
})
