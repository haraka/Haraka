import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { clientsOf, expect, OPERATOR, signIn, startExtra, test, url } from './support.ts'

const PERMISSIONS = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'

test('AD-SEC-001: the app page and its config carry the full CSP and the other security headers', async ({
  request,
}) => {
  for (const file of ['/admin/', '/admin/config.json', '/admin/favicon.svg']) {
    const h = (await request.get(file)).headers()
    expect(h['content-security-policy'], file).toBe(
      [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data:",
        "connect-src 'self'",
        "manifest-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
        "object-src 'none'",
      ].join('; '),
    )
    expect(h['x-frame-options'], file).toBe('DENY')
    expect(h['x-content-type-options'], file).toBe('nosniff')
    expect(h['referrer-policy'], file).toBe('no-referrer')
    expect(h['cross-origin-opener-policy'], file).toBe('same-origin')
    expect(h['cross-origin-resource-policy'], file).toBe('same-origin')
    expect(h['permissions-policy'], file).toBe(PERMISSIONS)
  }
  const html = await (await request.get('/admin/')).text()
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/)
  expect(html).not.toMatch(/<style/)
  expect(html).not.toMatch(/ style=/)
  expect(html).not.toMatch(/ on[a-z]+=/)
})

test('AD-SEC-001: the page cannot be framed', async ({ page }) => {
  // a same-origin parent without a CSP of its own (the test hook's 404): an allowed frame shows its document here, a
  // refused one is an error page of another origin
  await page.goto(`${url()}/__test/blank`)
  const framed = await page.evaluate(
    (src) =>
      new Promise<string>((resolve) => {
        const frame = document.createElement('iframe')
        frame.onload = () => resolve(frame.contentDocument?.title ? 'framed' : 'blocked')
        frame.src = src
        document.body.append(frame)
      }),
    '/admin/',
  )
  expect(framed).toBe('blocked')

  // control: without its two anti-framing headers the same page does frame, so the check can tell
  await page.route('**/admin/', async (route) => {
    const res = await route.fetch()
    const headers = { ...res.headers() }
    delete headers['x-frame-options']
    headers['content-security-policy'] = "default-src 'none'"
    await route.fulfill({ response: res, headers })
  })
  const control = await page.evaluate(
    (src) =>
      new Promise<string>((resolve) => {
        const frame = document.createElement('iframe')
        frame.onload = () => resolve(frame.contentDocument?.title ? 'framed' : 'blocked')
        frame.src = src
        document.body.append(frame)
      }),
    '/admin/',
  )
  expect(control).toBe('framed')
})

test('AD-SEC-003: /admin redirects to /admin/; only GET and HEAD are allowed; HEAD has no body', async ({
  request,
}) => {
  const redirect = await request.get('/admin', { maxRedirects: 0 })
  expect(redirect.status()).toBe(308)
  expect(redirect.headers().location).toBe('/admin/')
  const withQuery = await request.get('/admin?lang=fr-CA', { maxRedirects: 0 })
  expect(withQuery.headers().location).toBe('/admin/?lang=fr-CA')
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'] as const) {
    const r = await request.fetch('/admin/', { method })
    expect(r.status(), method).toBe(405)
    expect(r.headers().allow, method).toBe('GET, HEAD')
  }
  const head = await request.head('/admin/')
  expect(head.status()).toBe(200)
  expect(head.headers()['content-type']).toContain('text/html')
  expect(Number(head.headers()['content-length'])).toBeGreaterThan(100)
  expect(await head.text()).toBe('')
  expect((await request.get('/adminx', { failOnStatusCode: false })).status()).toBe(404)
})

test('AD-SEC-005: hashed assets are immutable, others revalidate; ETag gives 304; br or gzip when accepted', async ({
  request,
}) => {
  const html = await (await request.get('/admin/')).text()
  const script = /src="\.?\/?(assets\/app-[^"]+\.js)"/.exec(html)?.[1] ?? /(assets\/app-[^"]+\.js)/.exec(html)?.[1]
  expect(script, 'the page names its script').toBeTruthy()
  const asset = `/admin/${script}`
  const plain = await request.get(asset, { headers: { 'accept-encoding': 'identity' } })
  expect(plain.status()).toBe(200)
  expect(plain.headers()['cache-control']).toBe('public, max-age=31536000, immutable')
  expect(plain.headers()['content-type']).toContain('text/javascript')
  expect(plain.headers()['content-encoding']).toBeUndefined()
  expect(plain.headers().vary).toContain('accept-encoding')
  const etag = plain.headers().etag as string
  expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/)
  const again = await request.get(asset, { headers: { 'if-none-match': etag, 'accept-encoding': 'identity' } })
  expect(again.status()).toBe(304)
  expect(await again.body()).toHaveLength(0)
  const br = await request.get(asset, { headers: { 'accept-encoding': 'br, gzip' } })
  expect(br.headers()['content-encoding']).toBe('br')
  const gzip = await request.get(asset, { headers: { 'accept-encoding': 'gzip' } })
  expect(gzip.headers()['content-encoding']).toBe('gzip')
  const refused = await request.get(asset, { headers: { 'accept-encoding': 'br;q=0, gzip;q=0' } })
  expect(refused.headers()['content-encoding']).toBeUndefined()
  expect(Number(br.headers()['content-length'])).toBeLessThan(Number(plain.headers()['content-length']))
  // the page itself and the config are not immutable
  expect((await request.get('/admin/')).headers()['cache-control']).toBe('no-cache')
  expect((await request.get('/admin/config.json')).headers()['cache-control']).toBe('no-cache')
})

test('AD-SEC-005: paths that climb out, dotfiles and unknown files are refused; there is no SPA fallback', async ({
  request,
}) => {
  const status = async (p: string) => (await request.get(p, { failOnStatusCode: false, maxRedirects: 0 })).status()
  for (const p of [
    '/admin/../package.json',
    '/admin/%2e%2e/package.json',
    '/admin/%2e%2e%2fpackage.json',
    '/admin/assets/..%2f..%2fx',
    '/admin/.env',
    '/admin/assets/.hidden',
    '/admin/a%00b',
    '/admin/a%5Cb',
  ])
    expect([400, 404], p).toContain(await status(p))
  expect(await status('/admin/nope.js')).toBe(404)
  expect(await status('/admin/accounts')).toBe(404)
  expect(await status('/admin/assets/')).toBe(404)
  const bad = await request.get('/admin/%E0%A4%A', { failOnStatusCode: false })
  expect([400, 404]).toContain(bad.status())
})

test('AD-SEC-006: without a built app the page answers 503 with Retry-After, config.json still answers, readyz fails', async ({
  request,
}) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'a1-shell-empty-'))
  const bare = await startExtra({ assets: empty })
  try {
    const page = await request.get(`${bare.url}/admin/`)
    expect(page.status()).toBe(503)
    expect(page.headers()['retry-after']).toBe('5')
    expect(page.headers()['content-type']).toContain('text/plain')
    expect(await page.text()).toBe(`admin UI unavailable: no index.html in ${empty}\n`)
    expect((await request.get(`${bare.url}/admin/assets/app.js`)).status()).toBe(503)
    const config = await request.get(`${bare.url}/admin/config.json`)
    expect(config.status()).toBe(200)
    expect((await config.json()).title).toBe('Haraka Admin')
    const op = await clientsOf(OPERATOR, bare.url)
    const ready = await op.fetch('/api/v1/readyz')
    expect(ready.status).toBe(503)
    const body = (await ready.json()) as { ready: boolean; checks: { name: string; ok: boolean; detail?: string }[] }
    expect(body.ready).toBe(false)
    expect(body.checks.find((c) => c.name === 'admin-ui')).toEqual({
      name: 'admin-ui',
      ok: false,
      detail: `no index.html in ${empty}`,
    })
  } finally {
    await bare.close()
    fs.rmSync(empty, { recursive: true, force: true })
  }
})

test('AD-SEC-007: the session cookie is __Host-, Secure, HttpOnly, SameSite=Strict, Path=/ and has no Domain', async ({
  page,
  request,
}) => {
  const login = await request.post('/auth/login', {
    data: { username: OPERATOR.username, password: OPERATOR.password, remember: true },
  })
  const header = login.headersArray().find((h) => h.name.toLowerCase() === 'set-cookie')?.value ?? ''
  expect(header).toMatch(/^__Host-haraka_session=[^;]+;/)
  expect(header).toContain('Path=/')
  expect(header).toContain('HttpOnly')
  expect(header).toContain('Secure')
  expect(header).toContain('SameSite=Strict')
  expect(header).not.toMatch(/Domain=/i)
  expect(header).toMatch(/Max-Age=1[0-9]{7}/)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const cookie = (await page.context().cookies()).find((c) => c.name === '__Host-haraka_session')
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/' })
  expect(await page.evaluate(() => document.cookie)).toBe('')
  // the 180 days
  expect((cookie?.expires ?? 0) - Date.now() / 1000).toBeGreaterThan(179 * 86_400)
  expect((cookie?.expires ?? 0) - Date.now() / 1000).toBeLessThan(181 * 86_400)
})
