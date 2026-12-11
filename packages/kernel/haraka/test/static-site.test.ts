import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib'
import { httpSchema } from '../src/config.ts'
import { createServer } from '../src/create-server.ts'
import type { Server } from '../src/server.ts'
import type { HttpMount } from '../src/service.ts'
import { type StaticSiteConfig, staticSiteMounts } from '../src/static-site.ts'
import { recordSink } from './support.ts'

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'static-site-'))
const site = path.join(work, 'site')
const outside = path.join(work, 'outside')
const guide = `<!doctype html><title>DNS</title>${'<p>Set the MX record.</p>'.repeat(200)}`
const app = `export const app = () => ${JSON.stringify('x'.repeat(3000))}\n`

function write(rel: string, body: string | Uint8Array) {
  const file = path.join(site, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}

before(() => {
  write('index.html', '<!doctype html><title>Home</title>')
  write('about.html', '<!doctype html><title>About</title>')
  write('guides/dns/index.html', guide)
  write('404.html', '<!doctype html><title>Not here</title>')
  write('_nuxt/app-Ab12Cd34.js', app)
  write('_nuxt/app-Ab12Cd34.js.br', brotliCompressSync(app))
  write('_nuxt/app-Ab12Cd34.js.gz', gzipSync(app))
  write('_nuxt/builds/latest.json', '{}')
  write('logo.png', new Uint8Array(2048).fill(7))
  write('.env', 'SECRET=1')
  write('.well-known/security.txt', 'Contact: mailto:security@example.test\n')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside secret')
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(site, 'escape.txt'))
  fs.symlinkSync(outside, path.join(site, 'escape-dir'))
  fs.symlinkSync(path.join(site, 'about.html'), path.join(site, 'alias.html'))
})
after(() => fs.rmSync(work, { recursive: true, force: true }))

const config = (over: Partial<StaticSiteConfig> = {}): StaticSiteConfig => ({
  root: site,
  prefix: '/',
  hosts: [],
  canonicalHost: '',
  immutable: ['/_nuxt/', '!/_nuxt/builds/'],
  maxAgeMs: 60_000,
  csp: "default-src 'self'",
  hstsMs: 365 * 86_400_000,
  compress: true,
  compressMin: 1024,
  ...over,
})

async function get(
  target: string,
  headers: Record<string, string> = {},
  over: Partial<StaticSiteConfig> = {},
  method = 'GET',
) {
  const mount = staticSiteMounts(config(over)).at(-1) as HttpMount
  const url = target.startsWith('http') ? target : `http://site.test${target}`
  const res = await mount.handle(new Request(url, { method, headers }), new AbortController().signal)
  return { res, status: res.status, body: Buffer.from(await res.arrayBuffer()) }
}

describe('static site: files under the root', () => {
  it('serves index.html for / and for a directory, with its content type', async () => {
    const r = await get('/')
    assert.equal(r.status, 200)
    assert.equal(r.body.toString(), '<!doctype html><title>Home</title>')
    assert.equal(r.res.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal((await get('/guides/dns/')).body.toString(), guide)
  })

  it('maps clean URLs to dir/index.html and to .html', async () => {
    assert.equal((await get('/guides/dns')).body.toString(), guide)
    assert.equal((await get('/about')).body.toString(), '<!doctype html><title>About</title>')
    assert.equal((await get('/about.html')).body.toString(), '<!doctype html><title>About</title>')
    assert.equal((await get('/about?ref=x')).status, 200)
    assert.equal((await get('/_nuxt/app-Ab12Cd34.js?v=build1')).body.toString(), app)
  })

  it('answers an unknown path with the site 404.html and status 404', async () => {
    const r = await get('/nope')
    assert.equal(r.status, 404)
    assert.equal(r.body.toString(), '<!doctype html><title>Not here</title>')
    assert.equal(r.res.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(r.res.headers.get('cache-control'), 'no-cache')
    assert.equal((await get('/about.html/')).status, 404)
    assert.equal((await get('/_nuxt')).status, 404)
  })

  it('answers a plain 404 when the site has no 404.html', async () => {
    const bare = path.join(work, 'bare')
    fs.mkdirSync(bare)
    const r = await get('/nope', {}, { root: bare })
    assert.equal(r.status, 404)
    assert.equal(r.res.headers.get('content-type'), 'text/plain; charset=utf-8')
  })

  it('gives content types by extension', async () => {
    assert.equal(
      (await get('/_nuxt/app-Ab12Cd34.js')).res.headers.get('content-type'),
      'text/javascript; charset=utf-8',
    )
    assert.equal((await get('/logo.png')).res.headers.get('content-type'), 'image/png')
    write('LICENSE', 'MIT')
    assert.equal((await get('/LICENSE')).res.headers.get('content-type'), 'application/octet-stream')
    write('search.wasm', new Uint8Array([0, 97, 115, 109]))
    write('guides/dns.md', '# DNS')
    assert.equal((await get('/search.wasm')).res.headers.get('content-type'), 'application/wasm')
    assert.equal((await get('/guides/dns.md')).res.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal((await get('/guides/dns')).body.toString(), guide)
    assert.equal((await get('/.well-known/security.txt')).res.headers.get('content-type'), 'text/plain; charset=utf-8')
  })

  it('answers 503 while the root is missing', async () => {
    const r = await get('/', {}, { root: path.join(work, 'not-yet') })
    assert.equal(r.status, 503)
  })

  it('serves below a prefix and redirects the bare prefix to its slash', async () => {
    const r = await get('/site?x=1', {}, { prefix: '/site' })
    assert.equal(r.status, 308)
    assert.equal(r.res.headers.get('location'), '/site/?x=1')
    assert.equal(
      (await get('/site/about', {}, { prefix: '/site' })).body.toString(),
      '<!doctype html><title>About</title>',
    )
  })

  it('answers 405 to other methods', async () => {
    const r = await get('/', {}, {}, 'POST')
    assert.equal(r.status, 405)
    assert.equal(r.res.headers.get('allow'), 'GET, HEAD')
  })

  it('streams a file too large to read at once', async () => {
    write('video.mp4', new Uint8Array(3 << 20).fill(9))
    const r = await get('/video.mp4')
    assert.equal(r.body.length, 3 << 20)
    assert.equal(r.res.headers.get('content-length'), String(3 << 20))
    const part = await get('/video.mp4', { range: 'bytes=1-2000000' })
    assert.equal(part.status, 206)
    assert.equal(part.body.length, 2_000_000)
  })

  it('answers HEAD with the headers and no body', async () => {
    const r = await get('/about', {}, {}, 'HEAD')
    assert.equal(r.status, 200)
    assert.equal(r.body.length, 0)
    assert.equal(r.res.headers.get('content-length'), String(fs.statSync(path.join(site, 'about.html')).size))
  })
})

describe('static site: never outside the root', () => {
  const leaked = (b: Buffer) => b.toString().includes('outside secret') || b.toString().includes('SECRET')

  it('refuses encoded traversal', async () => {
    for (const p of [
      '/..%2f..%2foutside/secret.txt',
      '/%2e%2e%2foutside%2fsecret.txt',
      '/guides/..%2f..%2f..%2foutside/secret.txt',
    ]) {
      const r = await get(p)
      assert.equal(r.status, 400, p)
      assert.equal(leaked(r.body), false, p)
    }
  })

  it('resolves dot segments the URL parser removes inside the root', async () => {
    for (const p of ['/%2e%2e/%2e%2e/outside/secret.txt', '/../../outside/secret.txt', '/guides/../about']) {
      const r = await get(p)
      assert.equal(leaked(r.body), false, p)
    }
    assert.equal((await get('/guides/%2e%2e/about')).status, 200)
  })

  it('refuses NUL and backslashes', async () => {
    assert.equal((await get('/index.html%00.png')).status, 400)
    assert.equal((await get('/..%5c..%5coutside%5csecret.txt')).status, 400)
    assert.equal((await get('/%E0%A4%A')).status, 400)
  })

  it('reads an encoded absolute path below the root', async () => {
    const r = await get('/%2f..%2foutside%2fsecret.txt')
    assert.equal(r.status, 400)
    const abs = await get(`/%2f${encodeURIComponent(outside.slice(1))}/secret.txt`)
    assert.equal(abs.status, 404)
    assert.equal(leaked(abs.body), false)
  })

  it('does not follow a symlink out of the root, but follows one inside it', async () => {
    for (const p of ['/escape.txt', '/escape-dir/secret.txt', '/escape-dir/']) {
      const r = await get(p)
      assert.equal(r.status, 404, p)
      assert.equal(leaked(r.body), false, p)
    }
    assert.equal((await get('/alias.html')).body.toString(), '<!doctype html><title>About</title>')
  })

  it('hides dotfiles except /.well-known/', async () => {
    const r = await get('/.env')
    assert.equal(r.status, 404)
    assert.equal(leaked(r.body), false)
    assert.equal((await get('/.well-known/security.txt')).status, 200)
    assert.equal((await get('/guides/.well-known/x')).status, 404)
  })
})

describe('static site: caching and validators', () => {
  it('sends ETag and Last-Modified, and 304 for a matching If-None-Match or If-Modified-Since', async () => {
    const first = await get('/about')
    const etag = first.res.headers.get('etag') as string
    const modified = first.res.headers.get('last-modified') as string
    assert.match(etag, /^"[^"]+"$/)
    assert.equal(modified, fs.statSync(path.join(site, 'about.html')).mtime.toUTCString())
    const inm = await get('/about', { 'if-none-match': `"other", W/${etag}` })
    assert.equal(inm.status, 304)
    assert.equal(inm.body.length, 0)
    assert.equal(inm.res.headers.get('etag'), etag)
    assert.equal((await get('/about', { 'if-none-match': '*' })).status, 304)
    assert.equal((await get('/about', { 'if-modified-since': modified })).status, 304)
    assert.equal((await get('/about', { 'if-modified-since': 'Thu, 01 Jan 1970 00:00:00 GMT' })).status, 200)
    // If-None-Match wins over If-Modified-Since (RFC 9110 §13.1.3)
    assert.equal((await get('/about', { 'if-none-match': '"other"', 'if-modified-since': modified })).status, 200)
    assert.equal((await get('/about', { 'if-modified-since': 'garbage' })).status, 200)
  })

  it('a changed file gets a new ETag', async () => {
    const before = (await get('/index.html')).res.headers.get('etag')
    write('index.html', '<!doctype html><title>Home v2</title>')
    const after = (await get('/index.html')).res.headers.get('etag')
    assert.notEqual(after, before)
  })

  it('marks the hashed asset prefixes immutable for a year and the rest short', async () => {
    const asset = await get('/_nuxt/app-Ab12Cd34.js')
    assert.equal(asset.res.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.equal((await get('/about')).res.headers.get('cache-control'), 'public, max-age=60')
    assert.equal((await get('/_nuxt/builds/latest.json')).res.headers.get('cache-control'), 'public, max-age=60')
    const custom = await get('/logo.png', {}, { immutable: ['/logo'], maxAgeMs: 5000 })
    assert.equal(custom.res.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.equal((await get('/about', {}, { maxAgeMs: 5000 })).res.headers.get('cache-control'), 'public, max-age=5')
  })
})

describe('static site: compression', () => {
  const js = '/_nuxt/app-Ab12Cd34.js'

  it('sends the precompressed .br or .gz the client accepts', async () => {
    const br = await get(js, { 'accept-encoding': 'gzip, deflate, br' })
    assert.equal(br.res.headers.get('content-encoding'), 'br')
    assert.equal(br.res.headers.get('vary'), 'accept-encoding')
    assert.equal(br.res.headers.get('content-length'), String(br.body.length))
    assert.equal(brotliDecompressSync(br.body).toString(), app)
    const gz = await get(js, { 'accept-encoding': 'br;q=0, gzip' })
    assert.equal(gz.res.headers.get('content-encoding'), 'gzip')
    assert.equal(gunzipSync(gz.body).toString(), app)
    const plain = await get(js)
    assert.equal(plain.res.headers.get('content-encoding'), null)
    assert.equal(plain.body.toString(), app)
    assert.notEqual(br.res.headers.get('etag'), plain.res.headers.get('etag'))
    assert.equal((await get(js, { 'accept-encoding': 'identity' })).res.headers.get('content-encoding'), null)
    assert.equal((await get(js, { 'accept-encoding': '*' })).res.headers.get('content-encoding'), 'br')
  })

  it('compresses other text on the fly above the size floor', async () => {
    const br = await get('/guides/dns', { 'accept-encoding': 'br' })
    assert.equal(br.res.headers.get('content-encoding'), 'br')
    assert.equal(br.res.headers.get('content-length'), null)
    assert.equal(brotliDecompressSync(br.body).toString(), guide)
    const gz = await get('/guides/dns', { 'accept-encoding': 'gzip' })
    assert.equal(gunzipSync(gz.body).toString(), guide)
    const etag = gz.res.headers.get('etag') as string
    assert.equal((await get('/guides/dns', { 'accept-encoding': 'gzip', 'if-none-match': etag })).status, 304)
    assert.equal((await get('/about', { 'accept-encoding': 'br' })).res.headers.get('content-encoding'), null)
    assert.equal((await get('/logo.png', { 'accept-encoding': 'br' })).res.headers.get('content-encoding'), null)
    const off = await get('/guides/dns', { 'accept-encoding': 'br' }, { compress: false })
    assert.equal(off.res.headers.get('content-encoding'), null)
    assert.equal(off.body.toString(), guide)
  })

  it('compresses the 404 page too', async () => {
    write('404.html', `<!doctype html>${'gone '.repeat(400)}`)
    const r = await get('/nope', { 'accept-encoding': 'gzip' })
    assert.equal(r.status, 404)
    assert.equal(gunzipSync(r.body).toString(), `<!doctype html>${'gone '.repeat(400)}`)
    write('404.html', '<!doctype html><title>Not here</title>')
  })
})

describe('static site: ranges', () => {
  const size = 2048

  it('serves one byte range as 206', async () => {
    const r = await get('/logo.png', { range: 'bytes=10-19' })
    assert.equal(r.status, 206)
    assert.equal(r.res.headers.get('content-range'), `bytes 10-19/${size}`)
    assert.equal(r.res.headers.get('content-length'), '10')
    assert.equal(r.body.length, 10)
    assert.equal(
      (await get('/logo.png', { range: 'bytes=-5' })).res.headers.get('content-range'),
      `bytes ${size - 5}-${size - 1}/${size}`,
    )
    assert.equal((await get('/logo.png', { range: 'bytes=2000-' })).body.length, 48)
    assert.equal((await get('/logo.png', { range: 'bytes=2000-99999' })).body.length, 48)
    assert.equal((await get('/logo.png')).res.headers.get('accept-ranges'), 'bytes')
  })

  it('answers 416 to an unsatisfiable range', async () => {
    const r = await get('/logo.png', { range: 'bytes=4096-' })
    assert.equal(r.status, 416)
    assert.equal(r.res.headers.get('content-range'), `bytes */${size}`)
    assert.equal((await get('/logo.png', { range: 'bytes=-0' })).status, 416)
  })

  it('ignores multiple, malformed and stale ranges', async () => {
    for (const range of ['bytes=0-1,4-5', 'bytes=5-1', 'items=0-1', 'bytes=x-']) {
      const r = await get('/logo.png', { range })
      assert.equal(r.status, 200, range)
      assert.equal(r.body.length, size, range)
    }
    const etag = (await get('/logo.png')).res.headers.get('etag') as string
    assert.equal((await get('/logo.png', { range: 'bytes=0-1', 'if-range': etag })).status, 206)
    assert.equal((await get('/logo.png', { range: 'bytes=0-1', 'if-range': '"stale"' })).status, 200)
    const modified = fs.statSync(path.join(site, 'logo.png')).mtime.toUTCString()
    assert.equal((await get('/logo.png', { range: 'bytes=0-1', 'if-range': modified })).status, 206)
    assert.equal(
      (await get('/logo.png', { range: 'bytes=0-1', 'if-range': 'Thu, 01 Jan 1970 00:00:00 GMT' })).status,
      200,
    )
  })

  it('serves a range of the identity bytes even when the client accepts compression', async () => {
    const r = await get('/guides/dns', { range: 'bytes=0-14', 'accept-encoding': 'br' })
    assert.equal(r.status, 206)
    assert.equal(r.res.headers.get('content-encoding'), null)
    assert.equal(r.body.toString(), guide.slice(0, 15))
  })
})

describe('static site: security headers', () => {
  it('sends nosniff and the CSP, and HSTS only over TLS', async () => {
    const plain = await get('/')
    assert.equal(plain.res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(plain.res.headers.get('content-security-policy'), "default-src 'self'")
    assert.equal(plain.res.headers.get('strict-transport-security'), null)
    const secure = await get('https://site.test/')
    assert.equal(secure.res.headers.get('strict-transport-security'), 'max-age=31536000')
    assert.equal((await get('https://site.test/nope')).res.headers.get('strict-transport-security'), 'max-age=31536000')
    const none = await get('https://site.test/', {}, { csp: '', hstsMs: 0 })
    assert.equal(none.res.headers.get('content-security-policy'), null)
    assert.equal(none.res.headers.get('strict-transport-security'), null)
    assert.equal((await get('/..%2f', {})).res.headers.get('x-content-type-options'), 'nosniff')
  })
})

describe('static site: hosts', () => {
  const hosts = ['harakamail.test', 'www.harakamail.test']

  it('scopes its mounts to the configured hosts, the exact / first', () => {
    const mounts = staticSiteMounts(config({ hosts }))
    assert.deepEqual(
      mounts.map((m) => [m.prefix, m.exact ?? false, m.hosts]),
      [
        ['/', true, hosts],
        ['/', false, hosts],
      ],
    )
    assert.deepEqual(
      staticSiteMounts(config({ prefix: '/site' })).map((m) => [m.prefix, m.hosts]),
      [['/site', undefined]],
    )
  })

  it('redirects the other hosts to the canonical one, keeping path and query', async () => {
    const r = await get('https://www.harakamail.test/guides/dns?x=1', {}, { hosts, canonicalHost: 'harakamail.test' })
    assert.equal(r.status, 301)
    assert.equal(r.res.headers.get('location'), 'https://harakamail.test/guides/dns?x=1')
    assert.equal(r.res.headers.get('strict-transport-security'), 'max-age=31536000')
    const apex = await get('https://harakamail.test/about', {}, { hosts, canonicalHost: 'harakamail.test' })
    assert.equal(apex.status, 200)
    assert.equal((await get('http://www.harakamail.test/about', {}, { hosts })).status, 200)
  })
})

describe('static site in the server: precedence, hosts, reload and deploys', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'static-server-'))
  const cfg = path.join(root, 'config')
  const release = (name: string, home: string) => {
    const dir = path.join(root, 'releases', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'index.html'), home)
    return dir
  }
  const httpIni = (staticSection: string) =>
    fs.writeFileSync(path.join(cfg, 'http.ini'), `[main]\nhost=127.0.0.1\nport=0\n${staticSection}`)
  let server: Server
  let port: number
  const requests: Record<string, unknown>[] = []
  const onRequest = (m: unknown) => void requests.push(m as Record<string, unknown>)

  before(async () => {
    fs.mkdirSync(cfg)
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"static-server-test","type":"module"}')
    // the webmail's shape: its app below /webmail and an exact `/` that redirects there
    fs.writeFileSync(
      path.join(root, 'mail.ts'),
      `export const service = () => ({ name: 'mail', http: [
        { prefix: '/webmail', auth: 'none', handle: async () => new Response('webmail') },
        { prefix: '/', exact: true, auth: 'none', handle: async () => new Response(null, { status: 302, headers: { location: '/webmail/' } }) },
      ] })\n`,
    )
    fs.writeFileSync(path.join(cfg, 'services'), `${path.join(root, 'mail.ts')}\n`)
    fs.writeFileSync(path.join(cfg, 'me'), 'static.test\n')
    fs.writeFileSync(path.join(cfg, 'log.ini'), '[main]\nlevel=warn\n')
    release('one', 'release one')
    release('two', 'release two')
    fs.symlinkSync(path.join(root, 'releases', 'one'), path.join(root, 'current'))
    httpIni('')
    diagnostics_channel.subscribe('haraka:http:request', onRequest)
    server = await createServer({ config: { dir: cfg }, log: { sinks: [recordSink()] } })
    await server.listen()
    port = server.http?.port as number
  })
  after(async () => {
    diagnostics_channel.unsubscribe('haraka:http:request', onRequest)
    await server?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const fetchAs = async (target: string, host = 'mail.test') => {
    const res = await httpGet(port, target, { host })
    return res
  }

  it('without [static], / stays with the webmail redirect', async () => {
    const r = await fetchAs('/')
    assert.equal(r.status, 302)
    assert.equal(r.headers.location, '/webmail/')
    assert.equal((await fetchAs('/about')).status, 404)
  })

  it('a reload turns the site on at /: it takes /, the other mounts keep their paths', async () => {
    httpIni('[static]\nroot = current\n')
    await server.reload()
    const r = await fetchAs('/')
    assert.equal(r.status, 200)
    assert.equal(r.body, 'release one')
    assert.equal((await fetchAs('/webmail/x')).body, 'webmail')
    assert.equal((await fetchAs('/api/v1/livez')).status, 200)
    const seen = requests.findLast((m) => m.status === '200' && m.mount === '/')
    assert.ok(seen, JSON.stringify(requests))
  })

  it('lets a site page frame its own pages (an embedded slideshow); other origins and the other mounts stay unframeable', async () => {
    const page = await fetchAs('/')
    assert.equal(page.headers['x-frame-options'], 'SAMEORIGIN')
    assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'self'(;|$)/)
    assert.equal((await fetchAs('/webmail/x')).headers['x-frame-options'], 'DENY')
  })

  it('swapping the root symlink deploys the next release without a reload', async () => {
    const next = path.join(root, 'current.next')
    fs.symlinkSync(path.join(root, 'releases', 'two'), next)
    fs.renameSync(next, path.join(root, 'current'))
    assert.equal((await fetchAs('/')).body, 'release two')
  })

  it('with hosts, serves only those; other hosts keep the webmail redirect; www redirects to the apex', async () => {
    httpIni('[static]\nroot = current\nhosts = site.test, www.site.test\ncanonical_host = site.test\n')
    await server.reload()
    assert.equal((await fetchAs('/', 'site.test')).body, 'release two')
    assert.equal((await fetchAs('/', 'SITE.test:8443')).body, 'release two')
    const www = await fetchAs('/a?b=1', 'www.site.test:8443')
    assert.equal(www.status, 301)
    assert.equal(www.headers.location, 'http://site.test:8443/a?b=1')
    const mail = await fetchAs('/', 'mail.test')
    assert.equal(mail.status, 302)
    assert.equal(mail.headers.location, '/webmail/')
    assert.equal((await fetchAs('/index.html', 'mail.test')).status, 404)
    assert.equal((await fetchAs('/webmail/', 'site.test')).body, 'webmail')
  })
})

function httpGet(port: number, target: string, headers: Record<string, string>) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: target, headers, agent: false }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (d: string) => {
          body += d
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      })
      .on('error', reject)
  })
}

describe('http.ini [static]', () => {
  const read = async (input: unknown) => {
    const r = await httpSchema['~standard'].validate(input)
    assert.ok(!('issues' in r && r.issues), JSON.stringify(r))
    return (r as { value: { static: { root: string; immutable: readonly string[] } } }).value.static
  }

  it('is off by default and marks /_nuxt/ immutable except its builds', async () => {
    const s = await read({})
    assert.equal(s.root, '')
    assert.deepEqual(s.immutable, ['/_nuxt/', '!/_nuxt/builds/'])
  })

  it('reads v3 [main] docroot as the root unless [static] root is set', async () => {
    assert.equal((await read({ main: { docroot: '/srv/html' } })).root, '/srv/html')
    assert.equal((await read({ main: { docroot: '/srv/html' }, static: { root: '/srv/site' } })).root, '/srv/site')
  })
})
