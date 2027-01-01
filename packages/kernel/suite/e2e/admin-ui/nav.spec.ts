import { expect, test } from '@playwright/test'
import {
  assertWcagContrast,
  nav,
  OPERATOR,
  operatorApi,
  signIn,
  TENANT,
  TENANT_ADMIN,
  unique,
  USER,
} from './support.ts'

const links = async (page: import('@playwright/test').Page) => nav(page).getByRole('link').allTextContents()

test('operator sees every section', async ({ page }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  expect(await links(page)).toEqual([
    'Dashboard',
    'Domains',
    'Accounts',
    'Groups & lists',
    'Aliases',
    'Tenants',
    'Queue',
    'Bulk queue',
    'Egress IPs',
    'Shaping',
    'Bans',
    'Certificates',
    'Retention',
    'Suppression',
    'My account',
  ])
  await expect(nav(page).getByRole('link', { name: 'Dashboard' })).toHaveAttribute('aria-current', 'page')
})

test('tenant admin sees its tenant: no dashboard, queue, bans; read-only domains', async ({ page }) => {
  const { directory } = await operatorApi()
  const team = `${unique('team')}@${TENANT.domain}`
  const group = await directory.createPrincipal({ kind: 'group', name: team, emails: [team], tenant: TENANT.id })
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  expect(await links(page)).toEqual(['Domains', 'Accounts', 'Groups & lists', 'Aliases', 'My account'])
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  const domains = page.getByRole('table', { name: 'Domains' })
  await expect(domains.getByRole('row')).toHaveCount(2)
  await expect(domains).toContainText(TENANT.domain)
  await expect(page.getByRole('link', { name: 'Add domain' })).toHaveCount(0)
  await domains.getByRole('link', { name: TENANT.domain }).click()
  await expect(page.getByRole('heading', { level: 1, name: TENANT.domain })).toBeVisible()
  await page.getByRole('tab', { name: 'DNS', exact: true }).click()
  await expect(page.getByRole('table', { name: 'DNS records to publish' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Generate/ })).toHaveCount(0)
  await page.getByRole('link', { name: 'Accounts', exact: true }).click()
  const accounts = page.getByRole('table', { name: 'Accounts' })
  await expect(accounts).toContainText(USER.username)
  await expect(accounts).not.toContainText(OPERATOR.username)
  await expect(page.getByRole('combobox', { name: 'Tenant', exact: true })).toHaveCount(0)
  await page.getByRole('link', { name: 'Groups & lists' }).click()
  // the held-post counts are the operator's
  const groups = page.getByRole('table', { name: 'Groups and lists' })
  await expect(groups).toContainText(team)
  await expect(groups.getByRole('link', { name: /held posts? to decide/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Held: / })).toHaveCount(0)
  await directory.deletePrincipal(group.id)
  await page.goto('/admin/#/queue')
  await expect(page.getByRole('heading', { level: 1, name: 'Not available' })).toBeVisible()
})

test('a plain user gets self-service only', async ({ page }) => {
  await signIn(page, USER.username, USER.password)
  expect(await links(page)).toEqual(['My account'])
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  for (const view of ['dashboard', 'accounts', 'domains', 'bans', 'bulk', 'egress', 'shaping']) {
    await page.goto(`/admin/#/${view}`)
    await expect(page.getByRole('heading', { level: 1, name: 'Not available' })).toBeVisible()
  }
})

test('mobile width: the menu button opens the navigation and nothing overflows', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const menu = page.getByRole('button', { name: 'Menu' })
  await expect(menu).toBeVisible()
  await expect(nav(page)).toBeHidden()
  await expect(menu).toHaveAttribute('aria-expanded', 'false')
  await menu.click()
  await expect(menu).toHaveAttribute('aria-expanded', 'true')
  await nav(page).getByRole('link', { name: 'Accounts' }).click()
  await expect(nav(page)).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'Accounts' })).toBeVisible()
  for (const view of ['accounts', 'queue', 'domains', 'me', 'dashboard']) {
    await page.goto(`/admin/#/${view}`)
    await expect(page.locator('#page-title')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
  }
})

test('every form control has an accessible name', async ({ page }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  for (const view of [
    'domains/new',
    'accounts',
    'groups',
    'aliases',
    'tenants',
    'queue',
    'bans',
    'certificates',
    'me',
  ]) {
    await page.goto(`/admin/#/${view}`)
    await expect(page.locator('#page-title')).toBeVisible()
    await page.waitForLoadState('networkidle')
    const unnamed = await page.evaluate(() =>
      [...document.querySelectorAll('input, select, textarea, button')]
        .filter((el) => {
          const e = el as HTMLInputElement
          const label = e.labels?.length ? [...e.labels].map((l) => l.textContent).join('') : ''
          return !(label.trim() || e.getAttribute('aria-label') || (e.tagName === 'BUTTON' && e.textContent?.trim()))
        })
        .map((el) => el.outerHTML.slice(0, 80)),
    )
    expect(unnamed, view).toEqual([])
  }
})

test('theme toggle cycles system, light, dark and persists across reload', async ({ page }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(page.locator('html')).not.toHaveAttribute('data-theme')
  await page.getByRole('button', { name: /Theme: system/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.getByRole('button', { name: /Theme: light/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.getByRole('button', { name: /Theme: dark/ }).click()
  await expect(page.locator('html')).not.toHaveAttribute('data-theme')
})

test('dashboard shows KPI summary strip and clean traffic metrics', async ({ page }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const kpi = page.getByRole('region', { name: 'Server summary' })
  await expect(kpi).toBeVisible()
  await expect(kpi).toContainText('Ready')
  await expect(kpi).toContainText('Messages in')
  await expect(kpi).toContainText('Open connections')
  await expect(kpi).toContainText('Queue items')
  await expect(page.getByText('not exported yet')).toHaveCount(0)
})

test('WCAG AA (>= 4.5:1) visible-text contrast passes across admin views in light and dark mode', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  // Login screen (light & dark)
  await page.goto('/admin/')
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await assertWcagContrast(page, 'admin-login-light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await assertWcagContrast(page, 'admin-login-dark')
  await page.emulateMedia({ colorScheme: 'light' })

  await signIn(page, OPERATOR.username, OPERATOR.password)
  const views = [
    'dashboard',
    'domains',
    `domains/${TENANT.domain}`,
    'accounts',
    'groups',
    'aliases',
    'tenants',
    'queue',
    'bans',
    'certificates',
    'me',
  ]
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    for (const view of views) {
      await page.goto(`/admin/#/${view}`)
      await expect(page.locator('#page-title')).toBeVisible()
      await page.waitForLoadState('networkidle')
      await assertWcagContrast(page, `admin-${view}-${scheme}`)
    }
  }
})

test('the header links back to the webmail, which shares the session', async ({ page }) => {
  await signIn(page, USER.username, USER.password)
  const back = page.getByRole('link', { name: 'Back to webmail' })
  await expect(back).toHaveAttribute('href', '/webmail/')
  const session = page.waitForResponse((r) => r.url().endsWith('/auth/session'))
  await back.click()
  await expect(page).toHaveURL(/\/webmail\/$/)
  expect((await session).status()).toBe(200)
})
