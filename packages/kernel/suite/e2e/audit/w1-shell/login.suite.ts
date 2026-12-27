import { expect, suiteSignIn, test } from './kit.ts'
import { ALICE, useSuite } from './suite.ts'

useSuite({ prepare: async (s) => void (await s.mail([{ subject: 'Hello', at: '2026-11-01T10:00:00Z' }])) })

async function signIn(page: import('@playwright/test').Page, url: string) {
  await page.goto(url)
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

test('WM-LGN-014: ?return= takes a signed-in visitor to a same-origin path, and nothing else', async ({ page }) => {
  await signIn(page, '/webmail/?return=%2Fwebmail%2F%23%2Fsettings')
  await expect(page).toHaveURL(/\/webmail\/#\/settings$/)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  // already signed in: straight there
  await page.goto('/webmail/?return=%2Fwebmail%2F%23%2Fcontacts')
  await expect(page).toHaveURL(/\/webmail\/#\/contacts$/)
  // other origins, protocol-relative paths, schemes and backslash tricks are ignored: the app opens as usual
  for (const bad of [
    'https%3A%2F%2Fevil.example%2F',
    '%2F%2Fevil.example%2Fx',
    'javascript%3Aalert(1)',
    '%2F%5Cevil.example',
  ]) {
    await page.goto(`/webmail/?return=${bad}`)
    await expect(page.locator('.app[data-status=ready]'), bad).toBeAttached()
    expect(new URL(page.url()).origin, bad).toBe(new URL(test.info().project.use.baseURL ?? page.url()).origin)
    expect(page.url(), bad).toContain('/webmail/?return=')
  }
})

test('WM-LGN-014: after signing in, the same-origin path of ?return= opens in the signed-out case too', async ({
  page,
}) => {
  await suiteSignIn(page)
  await page.getByRole('button', { name: /^Account / }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await signIn(page, '/webmail/?return=%2Fwebmail%2F%23%2Fcalendar')
  await expect(page).toHaveURL(/\/webmail\/#\/calendar$/)
})

test('WM-LGN-012: a session the server ended goes back to the sign-in form at the next click, and the icon badge is cleared', async ({
  page,
  problems,
}) => {
  problems.allow.push(/401/)
  await page.addInitScript(() => {
    const w = window as unknown as { badge: (number | null)[] }
    w.badge = []
    Object.defineProperty(navigator, 'setAppBadge', {
      value: async (n: number) => void w.badge.push(n),
      configurable: true,
    })
    Object.defineProperty(navigator, 'clearAppBadge', {
      value: async () => void w.badge.push(null),
      configurable: true,
    })
  })
  await suiteSignIn(page)
  // the session ends on the server
  const status = await page.evaluate(async () => {
    const { csrfToken } = (await (await fetch('/auth/session')).json()) as { csrfToken: string }
    return (await fetch('/auth/logout', { method: 'POST', headers: { 'x-csrf-token': csrfToken }, body: '{}' })).status
  })
  expect(status).toBe(204)
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expect(page.locator('.app')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { badge: (number | null)[] }).badge.at(-1))).toBeNull()
})
