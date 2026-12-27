import { request as rawRequest } from 'node:http'
import { expect, test } from './kit.ts'
import { useSuite } from './suite.ts'

// A suite whose static site host is one of its own names, as in e2e/webmail/suite/origin.suite.ts.
const suite = useSuite({
  files: {
    'jmap.ini': '[main]\npublic_url=http://mail.suite.test\n',
    'http.ini': '[main]\nhost=127.0.0.1\nport=0\n[static]\nroot=site\nhosts=site.localhost\n',
  },
})

/** One request with the path exactly as written: the HTTP client of the test would tidy `..` away. */
function raw(path: string, method = 'GET', headers: Record<string, string> = {}) {
  const url = new URL(suite.base)
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>(
    (resolve, reject) => {
      const req = rawRequest({ host: url.hostname, port: url.port, path, method, headers }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }),
        )
      })
      req.on('error', reject)
      req.end()
    },
  )
}

test('WM-SRV-001: the app page answers 200 with a strict CSP and anti-framing headers', async ({ request }) => {
  const r = await request.get('/webmail/')
  expect(r.status()).toBe(200)
  expect(r.headers()['content-type']).toContain('text/html')
  const csp = r.headers()['content-security-policy'] ?? ''
  expect(csp).toContain("script-src 'self'")
  expect(csp).toContain("frame-ancestors 'none'")
  expect(csp).toContain("object-src 'none'")
  expect(r.headers()['x-frame-options']).toBe('DENY')
  expect(r.headers()['x-content-type-options']).toBe('nosniff')
})

test('WM-SRV-002: the bare address and the address without a slash lead to /webmail/', async ({ request }) => {
  const bare = await request.get('/', { maxRedirects: 0 })
  expect(bare.status()).toBe(302)
  expect(bare.headers().location).toBe('/webmail/')
  const noSlash = await request.get('/webmail?return=%2Fbook%2Fx', { maxRedirects: 0 })
  expect(noSlash.status()).toBe(308)
  expect(noSlash.headers().location).toBe('/webmail/?return=%2Fbook%2Fx')
  const post = await request.post('/', { maxRedirects: 0 })
  expect(post.status()).toBe(405)
  expect(post.headers().allow).toBe('GET, HEAD')
})

test('WM-SRV-003: config, manifest and page are named after the Host that asked, a foreign Host gets the title', async ({
  request,
}) => {
  const port = new URL(suite.base).port
  const named = { host: `site.localhost:${port}` }
  const config = (await (await request.get('/webmail/config.json', { headers: named })).json()) as Record<
    string,
    unknown
  >
  expect(config.title).toBe('site.localhost mail')
  expect(config).toMatchObject({ authUrl: '/auth', auth: 'cookie', undoSendMs: 10_000, smime: true })
  expect(config).toHaveProperty('adminUrl')
  const manifest = (await (await request.get('/webmail/manifest.webmanifest', { headers: named })).json()) as {
    name: string
    short_name: string
  }
  expect(manifest.name).toBe('site.localhost mail')
  const page = await (await request.get('/webmail/', { headers: named })).text()
  expect(page).toContain('<meta name="apple-mobile-web-app-title" content="site.localhost">')
  const foreign = (await (await request.get('/webmail/config.json', { headers: { host: 'evil.example' } })).json()) as {
    title: string
  }
  expect(foreign.title).toBe('Haraka Webmail')
  const foreignManifest = (await (
    await request.get('/webmail/manifest.webmanifest', { headers: { host: 'evil.example' } })
  ).json()) as { name: string }
  expect(foreignManifest.name).toBe('Haraka Webmail')
})

test('WM-SRV-006: the S/MIME trust roots are a PEM bundle while S/MIME is on', async ({ request }) => {
  const r = await request.get('/webmail/smime-roots.pem')
  expect(r.status()).toBe(200)
  const pem = await r.text()
  expect(pem).toContain('-----BEGIN CERTIFICATE-----')
  expect(pem.match(/-----BEGIN CERTIFICATE-----/g)?.length).toBeGreaterThan(50)
})

test('WM-SRV-007: hashed assets are cached for a year, answer 304 to their ETag and come compressed', async ({
  request,
}) => {
  const page = await (await request.get('/webmail/')).text()
  const name = /\/webmail\/(assets\/app-[A-Z0-9]+\.js)|"\.?\/?(assets\/app-[A-Z0-9]+\.js)"/i.exec(page)
  const asset = name?.[1] ?? name?.[2]
  expect(asset, 'the page names its script').toBeTruthy()
  const url = `/webmail/${asset}`
  const first = await request.get(url, { headers: { 'accept-encoding': 'identity' } })
  expect(first.status()).toBe(200)
  expect(first.headers()['cache-control']).toBe('public, max-age=31536000, immutable')
  const etag = first.headers().etag as string
  expect(etag).toMatch(/^"/)
  const again = await request.get(url, { headers: { 'if-none-match': etag }, maxRedirects: 0 })
  expect(again.status()).toBe(304)
  const br = await raw(url, 'GET', { 'accept-encoding': 'br' })
  expect(br.headers['content-encoding']).toBe('br')
  expect(br.headers.vary).toBe('accept-encoding')
  const gzip = await raw(url, 'GET', { 'accept-encoding': 'gzip' })
  expect(gzip.headers['content-encoding']).toBe('gzip')
  const shell = await request.get('/webmail/')
  expect(shell.headers()['cache-control']).toBe('no-cache')
})

test('WM-SRV-008: other methods get 405 with Allow, paths that could escape the app get 400', async ({ request }) => {
  const post = await request.post('/webmail/', { data: '{}' })
  expect(post.status()).toBe(405)
  expect(post.headers().allow).toBe('GET, HEAD')
  for (const path of ['/webmail/.env', '/webmail/a%5Cb', '/webmail/%00', '/webmail/%zz']) {
    const r = await raw(path)
    expect(r.status, path).toBe(400)
    expect(r.body, path).toBe('bad path')
  }
  const dots = await raw('/webmail/../x')
  expect(dots.status, 'the address is tidied to /x before the app sees it').not.toBe(200)
  expect((await raw('/webmail/nothing-here.js')).status).toBe(404)
})
