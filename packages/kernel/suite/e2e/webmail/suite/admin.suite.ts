import { type APIRequestContext, expect, type Page, request, test } from '@playwright/test'
import { ALICE, OPERATOR } from './global-setup.ts'

/** The operator over HTTP Basic: the `__Host-` session cookie is Secure, which a request context keeps from 127.0.0.1. */
const operatorApi = (): Promise<APIRequestContext> =>
  request.newContext({
    baseURL: process.env.WEBMAIL_SUITE_URL,
    extraHTTPHeaders: {
      authorization: `Basic ${Buffer.from(`${OPERATOR.username}:${OPERATOR.password}`).toString('base64')}`,
    },
  })

/** Signs in and opens the account menu once the app has asked the admin API for the roles. */
async function accountMenu(page: Page, who: { username: string; password: string }): Promise<void> {
  const roles = page.waitForResponse((r) => r.url().endsWith('/api/v1/me'))
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await roles
  await page.getByRole('button', { name: `Account ${who.username}` }).click()
  await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeVisible()
}

test('an operator opens the admin panel from the account menu, signed in, and comes back', async ({ page }) => {
  await accountMenu(page, OPERATOR)
  await expect(page.getByRole('menuitem', { name: 'Account & security' })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Admin panel' }).click()
  await expect(page).toHaveURL(/\/admin\/(#.*)?$/)
  await expect(
    page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Dashboard' }),
  ).toBeVisible()
  await expect(page.getByLabel('Password')).toHaveCount(0)
  await page.getByRole('link', { name: 'Back to webmail' }).click()
  await expect(page).toHaveURL(/\/webmail\/$/)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
})

test('an ordinary user has no admin link and no to-do dot', async ({ page }) => {
  // a plain user's session would be refused with 403: the webmail does not ask
  const asked: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/v1/todo')) asked.push(r.url())
  })
  await accountMenu(page, ALICE)
  await expect(page.getByRole('menuitem', { name: 'Admin panel' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: 'Calendar' }).click()
  await expect(page.getByRole('tab', { name: 'Calendar' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.account .todo-dot')).toHaveCount(0)
  expect(asked).toEqual([])
})

test('what waits in the admin panel: a dot on the account button and the count on its Admin panel entry', async ({
  page,
}) => {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(OPERATOR.username)
  await page.getByLabel('Password').fill(OPERATOR.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  // the suite's domain has no records in DNS: its check fails until they are published
  const api = await operatorApi()
  let total = 0
  try {
    const doctor = await api.get('/api/v1/onboard/domains/suite.test/doctor')
    expect(doctor.status(), await doctor.text()).toBe(200)
    total = ((await (await api.get('/api/v1/todo')).json()) as { total: number }).total
  } finally {
    await api.dispose()
  }
  expect(total).toBeGreaterThan(0)
  const waiting = `${total} task${total === 1 ? '' : 's'} waiting in the admin panel`
  // the count is read again on every navigation
  const read = page.waitForResponse((r) => r.url().endsWith('/api/v1/todo'))
  await page.getByRole('tab', { name: 'Calendar' }).click()
  await read
  await expect(page.locator('.account .todo-dot')).toBeVisible()
  await expect(page.getByRole('button', { name: `Account ${OPERATOR.username}, ${waiting}` })).toBeVisible()
  await page.getByRole('button', { name: `Account ${OPERATOR.username}, ${waiting}` }).click()
  const item = page.getByRole('menuitem', { name: /Admin panel/ })
  await expect(item.locator('.ctx-badge')).toContainText(String(total))
  await expect(item).toHaveAccessibleName(`Admin panel ${waiting}`)
})
