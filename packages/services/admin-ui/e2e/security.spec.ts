import { expect, test } from '@playwright/test'
import { OPERATOR, signIn, watchErrors } from './support.ts'

test('the app page carries a strict CSP and anti-framing headers', async ({ request }) => {
  for (const path of ['/admin/', '/admin/config.json']) {
    const r = await request.get(path)
    const h = r.headers()
    const csp = h['content-security-policy'] ?? ''
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("style-src 'self'")
    expect(csp).toContain("connect-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("form-action 'none'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).not.toContain('unsafe-inline')
    expect(h['x-frame-options']).toBe('DENY')
    expect(h['x-content-type-options']).toBe('nosniff')
    expect(h['referrer-policy']).toBe('no-referrer')
    expect(h['cross-origin-opener-policy']).toBe('same-origin')
    expect(h['cross-origin-resource-policy']).toBe('same-origin')
  }
  const html = await (await request.get('/admin/')).text()
  expect(html).not.toMatch(/<script>(?!<)/)
  expect(html).not.toMatch(/ style=/)
})

test('the app runs under its CSP without violations', async ({ page }) => {
  const errors = watchErrors(page)
  const violations: string[] = []
  await page.exposeFunction('cspViolation', (v: string) => violations.push(v))
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) =>
      (window as unknown as { cspViolation: (v: string) => void }).cspViolation(
        `${e.violatedDirective} ${e.blockedURI}`,
      ),
    )
  })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  for (const view of ['dashboard', 'domains', 'accounts', 'queue', 'bans', 'me']) {
    await page.goto(`/admin/#/${view}`)
    await expect(page.locator('#page-title')).toBeVisible()
  }
  await page.getByRole('button', { name: 'Set up two-step sign-in' }).click()
  await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible()
  expect(violations).toEqual([])
  expect(errors).toEqual([])
})

test('writes without the CSRF token are refused, even with the session cookie', async ({ page }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const statuses = await page.evaluate(async () => {
    const put = await fetch('/api/v1/directory/tenants/csrf-probe', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    })
    const dkim = await fetch('/api/v1/onboard/domains/admin.test/dkim', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': 'forged' },
      body: '{}',
    })
    const logout = await fetch('/auth/logout', { method: 'POST' })
    const tenants = await (await fetch('/api/v1/directory/tenants')).json()
    return [
      put.status,
      dkim.status,
      logout.status,
      (tenants as { items: { id: string }[] }).items.some((t) => t.id === 'csrf-probe'),
    ]
  })
  expect(statuses).toEqual([403, 403, 403, false])
  // still signed in
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
})

test('a session that ends server-side sends the app back to sign-in', async ({ page, context }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await context.clearCookies()
  await page.getByRole('link', { name: 'Accounts', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toContainText('session has ended')
})
