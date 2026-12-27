import { fitProblems, measureFit } from '../../support/fit.ts'
import { test as base } from '@playwright/test'
import { evidence, expect, nav, OPERATOR, signIn, startTls } from './support.ts'

// the server over HTTPS: WebKit keeps the session cookie only from an HTTPS page
const test = base.extend<object, { tls: { url: string } }>({
  tls: [
    // biome-ignore lint/correctness/noEmptyPattern: a worker fixture takes the destructured first argument
    async ({}, use) => {
      const server = await startTls()
      await use(server)
      await server.close()
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ tls }, use) => {
    await use(tls.url)
  },
})

const TAP = 44

test('AD-SHELL-010: the menu opens and closes by button, link, Escape and the backdrop; the name and webmail label hide', async ({
  page,
}) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const menu = page.getByRole('button', { name: 'Menu' })
  const shell = page.locator('.shell')
  await expect(nav(page)).toBeHidden()
  await expect(menu).toHaveAttribute('aria-expanded', 'false')
  await expect(shell).toHaveAttribute('data-menu', 'closed')
  // what the top bar keeps on a phone: icons, not the name or the label
  await expect(page.locator('.topbar .who')).toBeHidden()
  await expect(page.locator('.topbar .topbar-label')).toBeHidden()
  await expect(page.getByRole('link', { name: 'Back to webmail' })).toBeVisible()

  await menu.click()
  await expect(nav(page)).toBeVisible()
  await expect(menu).toHaveAttribute('aria-expanded', 'true')
  await expect(shell).toHaveAttribute('data-menu', 'open')
  await nav(page).getByRole('link', { name: 'Accounts' }).click()
  await expect(nav(page)).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'Accounts' })).toBeVisible()

  await menu.click()
  await expect(nav(page)).toBeVisible()
  // the key listener is added after the menu paints: press until it is there
  await expect(async () => {
    await page.keyboard.press('Escape')
    await expect(nav(page)).toBeHidden({ timeout: 500 })
  }).toPass()
  await expect(menu).toHaveAttribute('aria-expanded', 'false')

  await menu.click()
  await expect(nav(page)).toBeVisible()
  const box = (await nav(page).boundingBox()) as { x: number; width: number }
  const viewport = page.viewportSize() as { width: number; height: number }
  await page.mouse.click(Math.min(viewport.width - 4, box.x + box.width + 20), viewport.height - 40)
  await expect(nav(page)).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'Accounts' })).toBeVisible()
})

test('AD-SHELL-010: the top bar controls are big enough to tap', async ({ page }) => {
  test.fail(true, 'BUG a1-shell-06: the top bar buttons are 32 px tall on a phone, under the 44 px tap target')
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const sizes = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.topbar button, .topbar a.button')]
      .filter((e) => e.checkVisibility())
      .map((e) => ({
        name: e.getAttribute('aria-label') ?? e.textContent?.trim() ?? '',
        width: Math.round(e.getBoundingClientRect().width),
        height: Math.round(e.getBoundingClientRect().height),
      })),
  )
  await evidence(page, 'a1-shell-06')
  expect(sizes.length).toBeGreaterThanOrEqual(3)
  expect(
    sizes.filter((s) => s.height < TAP || s.width < TAP),
    'controls under 44 x 44 px',
  ).toEqual([])
})

test('AD-SHELL-026: the sign-in screen and the main screens fit this phone, in light and dark', async ({ page }) => {
  const viewport = page.viewportSize() as { width: number }
  const problems: string[] = []
  const check = async (name: string) => {
    const fit = await measureFit(page)
    for (const p of fitProblems(fit)) problems.push(`${viewport.width} px, ${name}: ${p}`)
  }
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.goto('/admin/')
    await expect(page.locator('form.login-card')).toBeVisible()
    await check(`sign-in ${scheme}`)
  }
  await signIn(page, OPERATOR.username, OPERATOR.password)
  for (const view of ['dashboard', 'domains', 'accounts', 'groups', 'queue', 'bans', 'me']) {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme })
      await page.goto(`/admin/#/${view}`)
      await expect(page.locator('#page-title')).toBeVisible()
      await expect(page.locator('.loading')).toHaveCount(0)
      await check(`${view} ${scheme}`)
    }
  }
  expect(problems, 'what does not fit').toEqual([])
})

test('AD-SHELL-017: a notice shows above the content on a phone and clears itself', async ({ page }) => {
  // the worker's server serves both phone projects, so the password is changed to itself
  const user = { name: OPERATOR.username, password: OPERATOR.password }
  await page.clock.install()
  await signIn(page, user.name, user.password)
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
  await page.getByRole('button', { name: 'Menu' }).click()
  await nav(page).getByRole('link', { name: 'My account' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  const pw = page.getByRole('region', { name: 'Change password' })
  await pw.getByLabel('Current password').fill(user.password)
  await pw.getByLabel('New password', { exact: true }).fill(user.password)
  await pw.getByLabel('Repeat new password').fill(user.password)
  await pw.getByRole('button', { name: 'Change password' }).click()
  const toast = page.locator('.toast')
  await expect(toast).toContainText('Password changed')
  await expect(toast).toBeInViewport({ ratio: 1 })
  await page.clock.runFor(4_500)
  await expect(toast).toBeEmpty()
})
