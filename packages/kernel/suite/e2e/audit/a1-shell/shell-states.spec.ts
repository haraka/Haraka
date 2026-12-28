import type { Page } from '@playwright/test'
import { expect, OPERATOR, queueOne, newUser, signIn, test } from './support.ts'

const alert = (page: Page) => page.getByRole('alert').first()

test('AD-SHELL-023: a list shows Loading while it waits, an empty state when it has nothing, an alert when it fails', async ({
  page,
  watch,
}) => {
  watch.allow(/status of 500/)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/dashboard')

  let release: () => void = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  await page.route('**/api/v1/directory/domains', async (route) => {
    await gate
    await route.fulfill({ json: { items: [] } })
  })
  await page.goto('/admin/#/domains')
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: /Loading/ })
      .first(),
  ).toBeVisible()
  release()
  await expect(page.getByText('No domains yet.')).toBeVisible()
  await expect(page.getByRole('status').filter({ hasText: /Loading/ })).toHaveCount(0)

  await page.unroute('**/api/v1/directory/domains')
  await page.route('**/api/v1/directory/domains', (route) => route.fulfill({ status: 500, body: '' }))
  await page.goto('/admin/#/accounts')
  await page.goto('/admin/#/domains')
  await expect(alert(page)).toContainText('The server answered 500.')
  // the shell around it still works
  await page.getByRole('link', { name: 'Tenants' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Tenants' })).toBeVisible()
})

test('AD-SHELL-024: the problem type of a refusal becomes a catalog sentence, the server detail follows in brackets', async ({
  page,
  watch,
}) => {
  watch.allow(/status of (400|403|404|409|418|429|502|503)/)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const cases: { status: number; type?: string; detail?: string; text: string }[] = [
    {
      status: 400,
      type: 'invalid-request',
      detail: 'name is required',
      text: 'The server did not accept the request. (name is required)',
    },
    { status: 403, type: 'forbidden', detail: 'not yours', text: 'You do not have permission to do that. (not yours)' },
    {
      status: 404,
      type: 'not-found',
      detail: 'no such tenant',
      text: 'Not found. It may have been deleted, or it belongs to another tenant. (no such tenant)',
    },
    { status: 409, type: 'conflict', detail: 'acme exists', text: 'That already exists. (acme exists)' },
    {
      status: 409,
      type: 'in-use',
      detail: 'still has domains',
      text: 'It is still in use. Remove what depends on it first. (still has domains)',
    },
    {
      status: 429,
      type: 'rate-limited',
      detail: 'wait 30 s',
      text: 'Too many requests. Wait a moment and try again. (wait 30 s)',
    },
    {
      status: 503,
      type: 'temporarily-unavailable',
      text: 'The service is temporarily unavailable. Try again shortly.',
    },
    { status: 503, detail: 'down for maintenance', text: 'down for maintenance (503)' },
    { status: 418, type: 'teapot', detail: 'short and stout', text: 'short and stout (418)' },
    { status: 502, text: 'The server answered 502.' },
  ]
  for (const c of cases) {
    await page.route('**/api/v1/directory/tenants', (route) =>
      route.fulfill({
        status: c.status,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          ...(c.type ? { type: c.type } : {}),
          status: c.status,
          ...(c.detail ? { detail: c.detail } : {}),
        }),
      }),
    )
    await page.goto('/admin/#/queue')
    await page.goto('/admin/#/tenants')
    await expect(alert(page), `${c.status} ${c.type ?? ''}`).toHaveText(c.text)
    await page.unroute('**/api/v1/directory/tenants')
  }
})

test('AD-SHELL-024: fr-CA has its own sentences for the same problems', async ({ page, watch }) => {
  watch.allow(/status of 409/)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.route('**/api/v1/directory/tenants', (route) =>
    route.fulfill({
      status: 409,
      contentType: 'application/problem+json',
      body: JSON.stringify({ type: 'conflict', status: 409, detail: 'acme exists' }),
    }),
  )
  await page.goto('/admin/?lang=fr-CA#/tenants')
  await expect(alert(page)).toHaveText('Cet élément existe déjà. (acme exists)')
})

test('AD-SHELL-025: times are UTC, relative times and sizes follow the language', async ({ page }) => {
  const sender = await newUser('fmt')
  await queueOne(sender)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const oldest = page.getByRole('definition').filter({ hasText: /UTC/ })
  await page.goto('/admin/#/dashboard')
  await expect(oldest.first()).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \((just now|\d+ (min|h|d) ago)\)$/)
  const size = page.getByRole('term').filter({ hasText: /^Size$/ })
  await expect(size.locator('xpath=following-sibling::dd[1]')).toHaveText(/^\d+(\.\d)? (B|KB|MB|GB)$/)
  await page.goto('/admin/?lang=fr-CA#/dashboard')
  await expect(page.getByRole('definition').filter({ hasText: /UTC/ }).first()).toHaveText(
    /^\d{4}-\d{2}-\d{2} \d{2} h \d{2} UTC \((à l’instant|il y a \d+ (min|h|j))\)$/,
  )
  await expect(
    page
      .getByRole('term')
      .filter({ hasText: /^Taille$/ })
      .locator('xpath=following-sibling::dd[1]'),
  ).toHaveText(/^\d+(,\d)?\u00a0(o|Ko|Mo|Go)$/)
  // a count in the language's own grouping
  await expect(page.getByRole('region', { name: 'Résumé du serveur' })).toBeVisible()
})

test('AD-SHELL-025: a time near now reads "just now", then minutes and hours as the clock moves', async ({ page }) => {
  const sender = await newUser('fmt2')
  await queueOne(sender)
  await page.clock.install()
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/dashboard')
  const oldest = page.getByRole('definition').filter({ hasText: /UTC/ }).first()
  await expect(oldest).toContainText(/just now|min ago/)
  await page.clock.fastForward(2 * 3_600_000)
  await page.goto('/admin/#/queue')
  await page.goto('/admin/#/dashboard')
  await expect(page.getByRole('definition').filter({ hasText: /UTC/ }).first()).toContainText(/\(\d+ h ago\)/)
})

test('AD-SHELL-031: no service worker or manifest; a failed call says the server cannot be reached; reload after the network returns restores the view', async ({
  page,
  context,
  watch,
}) => {
  watch.allow(/Failed to load resource|ERR_INTERNET_DISCONNECTED|net::/)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/accounts')
  await expect(page.getByRole('heading', { level: 1, name: 'Accounts' })).toBeVisible()
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0)
  await expect(page.locator('link[rel=manifest]')).toHaveCount(0)

  await context.setOffline(true)
  await page.getByRole('link', { name: 'Tenants' }).click()
  await expect(alert(page)).toHaveText('Cannot reach the server. Check your connection and try again.')
  // nothing retries by itself
  await context.setOffline(false)
  await page.waitForLoadState('networkidle')
  await expect(alert(page)).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Tenants' })).toBeVisible()
  await expect(page.getByRole('table', { name: 'Tenants' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('AD-SHELL-031: signing in while the network is down says the server cannot be reached, not a blank page', async ({
  page,
  context,
  watch,
}) => {
  watch.allow(/Failed to load resource|net::|ERR_INTERNET_DISCONNECTED/)
  await page.goto('/admin/')
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await context.setOffline(true)
  await page.getByLabel('Username or email').fill(OPERATOR.username)
  await page.getByLabel('Password').fill(OPERATOR.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(alert(page)).toHaveText('Cannot reach the server. Check your connection and try again.')
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled()
  await context.setOffline(false)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
})
