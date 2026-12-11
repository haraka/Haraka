import { expect, test } from '@playwright/test'
import { login, reset, rows } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

test('hostile HTML: sandboxed, no script, remote images blocked until asked, links noopener', async ({ page }) => {
  const remote: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('tracker.example')) remote.push(r.url())
  })
  await page.route('https://tracker.example/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') }),
  )
  await login(page)
  await page.getByLabel('Search mail').fill('"with a link"')
  await expect(page).toHaveURL(/with%20a%20link/)
  await expect(rows(page).first().locator('.preview')).toContainText('with a link')
  await rows(page).first().click()
  const frame = page.locator('.html-body iframe').first()
  await expect(frame).toBeVisible()
  expect(await frame.getAttribute('sandbox')).not.toContain('allow-scripts')
  const body = page.frameLocator('.html-body iframe').first()
  await expect(body.locator('a')).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(body.locator('a')).toHaveAttribute('target', '_blank')
  await expect(body.locator('img')).not.toHaveAttribute('src', /.+/)
  expect(await body.locator('[onclick]').count()).toBe(0)
  expect(await body.locator('script').count()).toBe(0)
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined()
  expect(remote).toEqual([])
  await page.getByRole('button', { name: 'Load images' }).click()
  await expect(body.locator('img')).toHaveAttribute('src', /^https:\/\/tracker\.example\//)
  await expect.poll(() => remote.length).toBeGreaterThan(0)
})

test('the app page carries a strict CSP and anti-framing headers', async ({ request }) => {
  const r = await request.get('/webmail/')
  const csp = r.headers()['content-security-policy'] ?? ''
  expect(csp).toContain("script-src 'self'")
  expect(csp).toContain("frame-ancestors 'none'")
  expect(csp).toContain("object-src 'none'")
  expect(r.headers()['x-frame-options']).toBe('DENY')
})

test('JMAP refuses a request without the CSRF token, even with the session cookie', async ({ page }) => {
  await login(page)
  const status = await page.evaluate(async () => {
    const r = await fetch('/jmap/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ using: [], methodCalls: [] }),
    })
    return r.status
  })
  expect(status).toBe(403)
})
