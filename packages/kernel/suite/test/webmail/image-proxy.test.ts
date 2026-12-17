import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { addressList } from 'haraka/core/public-net'
import { createImageProxy, type ImageProxy, minuteLimiter, persistentImageKey } from '../../src/webmail/image-proxy.ts'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

describe('image proxy', () => {
  let server: Server
  let origin: string
  const seen: { url: string; headers: IncomingHttpHeaders }[] = []
  before(async () => {
    server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers })
      const url = req.url ?? ''
      if (url === '/dot.png') {
        res.writeHead(200, { 'content-type': 'image/png; charset=binary', 'set-cookie': 'track=1' })
        return res.end(PNG)
      }
      if (url === '/page.html') {
        res.writeHead(200, { 'content-type': 'text/html' })
        return res.end('<script>1</script>')
      }
      if (url === '/logo.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' })
        return res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')
      }
      if (url === '/big.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': '5000' })
        return res.end(Buffer.alloc(5000))
      }
      if (url === '/chunked.png') {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.write(Buffer.alloc(600))
        return res.end(Buffer.alloc(600))
      }
      if (url === '/broken.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': '900' })
        res.write(Buffer.alloc(10))
        return setTimeout(() => res.destroy(), 20)
      }
      if (url === '/moved') {
        res.writeHead(302, { location: '/dot.png' })
        return res.end()
      }
      if (url === '/loop') {
        res.writeHead(302, { location: '/loop' })
        return res.end()
      }
      res.writeHead(404, { 'content-type': 'image/png' })
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const loopback = addressList(['127.0.0.0/8'])
  const proxy = (o: Partial<Parameters<typeof createImageProxy>[0]> = {}): ImageProxy =>
    createImageProxy({ key: Buffer.alloc(32, 7), path: '/webmail/image', allow: () => loopback, maxBytes: 1000, ...o })
  const get = (p: ImageProxy, at: string, init: RequestInit = {}) =>
    p.handle(new Request(`https://mail.example${at}`, init))

  test('a signed URL is fetched without the reader’s cookies, referrer or user agent', async () => {
    const p = proxy()
    const signed = p.sign(`${origin}/dot.png`) as string
    assert.match(signed, /^\/webmail\/image\/[\w-]{22}\/[\w-]+$/)
    seen.length = 0
    const res = await get(p, signed, {
      headers: {
        cookie: 'session=secret',
        referer: 'https://mail.example/webmail/',
        'user-agent': 'ReaderBrowser/1.0',
        authorization: 'Basic eDp5',
      },
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'image/png')
    assert.equal(res.headers.get('cache-control'), 'private, max-age=600')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('set-cookie'), null)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG)
    const [upstream] = seen
    assert.equal(upstream?.headers.cookie, undefined)
    assert.equal(upstream?.headers.referer, undefined)
    assert.equal(upstream?.headers.authorization, undefined)
    assert.match(upstream?.headers['user-agent'] ?? '', /HarakaImageProxy/)
    const head = await get(p, signed, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
  })

  test('refuses unsigned, tampered and foreign-key URLs and other methods', async () => {
    const p = proxy()
    const signed = p.sign(`${origin}/dot.png`) as string
    const [, , , mac, url] = signed.split('/') as string[]
    const other = Buffer.from(`${origin}/page.html`).toString('base64url')
    seen.length = 0
    assert.equal((await get(p, `/webmail/image/${mac}/${other}`)).status, 403)
    assert.equal((await get(p, `/webmail/image/AAAA/${url}`)).status, 403)
    assert.equal((await get(p, `/webmail/image/${url}`)).status, 403)
    assert.equal((await get(p, `${signed}/x`)).status, 403)
    assert.equal((await get(proxy({ key: Buffer.alloc(32, 8) }), signed)).status, 403)
    assert.equal((await get(p, signed, { method: 'POST' })).status, 405)
    assert.deepEqual(seen, [])
  })

  test('signs only absolute http(s) URLs of sane length', () => {
    const p = proxy()
    assert.equal(p.sign('javascript:alert(1)'), null)
    assert.equal(p.sign('/relative.png'), null)
    assert.equal(p.sign('//host/x.png'), null)
    assert.equal(p.sign('https://['), null)
    assert.equal(p.sign(`https://x.example/${'a'.repeat(5000)}`), null)
    assert.ok(p.sign('HTTPS://x.example/a.png'))
  })

  test('a private address is refused before anything is sent', async () => {
    const p = proxy({ allow: () => undefined })
    seen.length = 0
    assert.equal((await get(p, p.sign(`${origin}/dot.png`) as string)).status, 502)
    assert.equal((await get(p, p.sign('http://10.0.0.1/dot.png') as string)).status, 502)
    assert.equal(
      (
        await get(
          proxy({ allow: () => undefined, lookup: (_h, _o, cb) => cb(null, [{ address: '192.168.1.5', family: 4 }]) }),
          p.sign('http://intranet.example/x.png') as string,
        )
      ).status,
      502,
    )
    assert.deepEqual(seen, [])
  })

  test('only raster images come back: HTML and SVG are refused', async () => {
    const p = proxy()
    assert.equal((await get(p, p.sign(`${origin}/page.html`) as string)).status, 415)
    assert.equal((await get(p, p.sign(`${origin}/logo.svg`) as string)).status, 415)
  })

  test('images over the size cap are refused, by length or while reading', async () => {
    const p = proxy()
    assert.equal((await get(p, p.sign(`${origin}/big.png`) as string)).status, 413)
    assert.equal((await get(p, p.sign(`${origin}/chunked.png`) as string)).status, 413)
  })

  test('follows a few redirects, each to a checked address; errors are 502', async () => {
    const p = proxy()
    assert.equal((await get(p, p.sign(`${origin}/moved`) as string)).status, 200)
    assert.equal((await get(p, p.sign(`${origin}/loop`) as string)).status, 502)
    assert.equal((await get(p, p.sign(`${origin}/missing.png`) as string)).status, 502)
    assert.equal((await get(p, p.sign(`${origin}/broken.png`) as string)).status, 502)
    const closed = createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>((resolve) => closed.close(() => resolve()))
    assert.equal((await get(p, p.sign(`http://127.0.0.1:${port}/x.png`) as string)).status, 502)
  })

  test('image requests per client address are limited a minute: 429 with Retry-After', async () => {
    let now = 0
    const p = proxy({ perIpPerMinute: 2, now: () => now })
    const signed = p.sign(`${origin}/dot.png`) as string
    const at = (ip: string) => p.handle(new Request(`https://mail.example${signed}`), undefined, ip)
    assert.equal((await at('192.0.2.1')).status, 200)
    assert.equal((await at('192.0.2.1')).status, 200)
    now = 15_000
    const limited = await at('192.0.2.1')
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('retry-after'), '45')
    assert.equal((await at('192.0.2.2')).status, 200)
    now = 60_000
    assert.equal((await at('192.0.2.1')).status, 200)
  })

  test('the limiter forgets ended windows once it holds many keys', () => {
    let now = 0
    const limited = minuteLimiter(1, () => now)
    for (let i = 0; i < 10_000; i++) limited(`k${i}`)
    assert.ok(limited('k0') > 0)
    now = 60_000
    assert.equal(limited('fresh'), 0)
    assert.equal(limited('k0'), 0)
    assert.equal(limited('k1', 2), 60_000)
  })

  test('the key is made once per install and read back', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'image-key-'))
    try {
      const file = path.join(dir, 'data', 'image-proxy.key')
      const key = persistentImageKey(file)
      assert.equal(key.length, 32)
      assert.deepEqual(persistentImageKey(file), key)
      assert.equal((await stat(file)).mode & 0o777, 0o600)
      assert.throws(() => persistentImageKey(dir), { code: 'EISDIR' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
