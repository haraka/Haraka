import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { getCACertificates } from 'node:tls'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { gunzipSync, brotliDecompressSync } from 'node:zlib'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, type LogRecord } from 'haraka/core'
import type { HarakaService, HttpMount, Server, ServiceContext } from 'haraka'
import { createServer } from 'haraka-suite'
import { buildCommand, buildFailed, buildUi, uiIsStale, userNameOf } from '../../src/webmail/build.ts'
import { appCsp, runtimeConfig, webmailConfigShape } from '../../src/webmail/config.ts'
import { DEFAULT_ASSETS, webmailService } from '../../src/webmail/index.ts'
import { asset, assetName, loadAssets, pickEncoding } from '../../src/webmail/static.ts'

/** Config directories made by `service()`, removed after the suite. */
const confDirs: string[] = []
after(async () => {
  for (const d of confDirs) await rm(d, { recursive: true, force: true })
})

async function service(
  dir: string,
  opts: Parameters<typeof webmailService>[0] = {},
  ini = '',
  ownHost?: ServiceContext['ownHost'],
) {
  const logs: LogRecord[] = []
  const log = createLogger({ sinks: [{ format: 'json', write: (r) => void logs.push(r) }] }, { scope: 'boot' })
  const confDir = await mkdtemp(path.join(tmpdir(), 'webmail-conf-'))
  confDirs.push(confDir)
  await writeFile(path.join(confDir, 'webmail.ini'), `[main]\nassets=${dir}\n${ini}`)
  const config = createConfigLoader({ kind: 'directory', dir: confDir, watch: false }, log)
  const ctx = {
    config,
    log,
    services: undefined,
    kernel: undefined,
    signal: undefined,
    ...(ownHost ? { ownHost } : {}),
  } as unknown as ServiceContext
  const svc: HarakaService = await webmailService(opts)(ctx)
  const mount = svc.http?.[0] as HttpMount
  const get = (p: string, init: RequestInit = {}) =>
    mount.handle(new Request(`http://mail.example${p}`, init), undefined)
  return { svc, mount, get, logs, confDir, config }
}

describe('webmail service', () => {
  let built: string
  before(async () => {
    built = await mkdtemp(path.join(tmpdir(), 'webmail-ui-'))
    const r = await buildUi({ outDir: built, minify: false })
    assert.match(r.script, /^assets\/app-[A-Z0-9]+\.js$/)
    assert.ok(r.bytes > 10_000)
  })
  after(() => rm(built, { recursive: true, force: true }))

  test("the service worker's cache is named after the build, so a new build drops the old assets", async () => {
    const html = await readFile(path.join(built, 'index.html'), 'utf8')
    const script = /src="\.\/(assets\/app-[^"]+\.js)"/.exec(html)?.[1] as string
    assert.ok((await readFile(path.join(built, 'sw.js'), 'utf8')).includes(script))
  })

  test('serves the app with security headers, caching, ETags and compression', async () => {
    const { svc, mount, get, logs } = await service(built)
    assert.equal(mount.prefix, '/webmail')
    assert.equal(mount.auth, 'none')
    await svc.start?.()
    assert.deepEqual(svc.health?.(), [{ name: 'webmail', ok: true }])
    assert.ok(logs.every((l) => l.scope === 'boot'))
    const index = await get('/webmail/')
    assert.equal(index.status, 200)
    assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(index.headers.get('cache-control'), 'no-cache')
    assert.equal(index.headers.get('x-frame-options'), 'DENY')
    assert.equal(index.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(index.headers.get('referrer-policy'), 'no-referrer')
    assert.match(index.headers.get('content-security-policy') ?? '', /script-src 'self'; .*frame-ancestors 'none'/)
    const html = await index.text()
    const script = /src="\.\/(assets\/app-[^"]+\.js)"/.exec(html)?.[1] as string
    assert.ok(script)
    const js = await get(`/webmail/${script}`, { headers: { 'accept-encoding': 'gzip, br;q=1' } })
    assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.equal(js.headers.get('content-encoding'), 'br')
    const plain = await readFile(path.join(built, script))
    assert.deepEqual(brotliDecompressSync(Buffer.from(await js.arrayBuffer())), plain)
    const gz = await get(`/webmail/${script}`, { headers: { 'accept-encoding': 'br;q=0, gzip' } })
    assert.equal(gz.headers.get('content-encoding'), 'gzip')
    assert.deepEqual(gunzipSync(Buffer.from(await gz.arrayBuffer())), plain)
    const etag = js.headers.get('etag') as string
    const again = await get(`/webmail/${script}`, { headers: { 'if-none-match': `W/${etag}, "other"` } })
    assert.equal(again.status, 304)
    const head = await get('/webmail/favicon.svg', { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-type'), 'image/svg+xml')
    assert.equal(await head.text(), '')
  })

  test('serves the home-screen icons: a PNG for iOS and PNGs in the manifest', async () => {
    const { svc, get } = await service(built)
    await svc.start?.()
    const html = await (await get('/webmail/')).text()
    const touch = /<link rel="apple-touch-icon" href="\.\/([^"]+)">/.exec(html)?.[1]
    assert.equal(touch, 'apple-touch-icon.png')
    const { icons } = (await (await get('/webmail/manifest.webmanifest')).json()) as {
      icons: { src: string; sizes: string; type: string }[]
    }
    const pngs = icons.filter((i) => i.type === 'image/png')
    assert.deepEqual(
      pngs.map((i) => i.sizes),
      ['192x192', '512x512'],
    )
    const files: [string, number][] = [
      ['apple-touch-icon.png', 180],
      ...pngs.map((i): [string, number] => [i.src.slice(2), Number.parseInt(i.sizes, 10)]),
    ]
    for (const [file, size] of files) {
      const res = await get(`/webmail/${file}`)
      assert.equal(res.status, 200, file)
      assert.equal(res.headers.get('content-type'), 'image/png')
      const png = Buffer.from(await res.arrayBuffer())
      // PNG IHDR: width and height at bytes 16 and 20
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size], file)
    }
  })

  test('redirects, refuses odd paths and methods, 404s unknown files', async () => {
    const { svc, get } = await service(built)
    await svc.start?.()
    const r = await get('/webmail?x=1')
    assert.equal(r.status, 308)
    assert.equal(r.headers.get('location'), '/webmail/?x=1')
    assert.equal((await get('/webmail/../etc/passwd')).status, 404)
    assert.equal((await get('/webmailx')).status, 404)
    for (const p of [
      '/webmail/%2e%2e%2fsecret',
      '/webmail/a%00b',
      '/webmail/a%5Cb',
      '/webmail/.env',
      '/webmail/%E0%A4%A',
    ]) {
      assert.equal((await get(p)).status, 400, p)
    }
    assert.equal((await get('/webmail/nope.js')).status, 404)
    const post = await get('/webmail/', { method: 'POST', body: 'x' })
    assert.equal(post.status, 405)
    assert.equal(post.headers.get('allow'), 'GET, HEAD')
    const mail = await service(built, { prefix: '/mail/' })
    const root = mail.svc.http?.[1] as HttpMount
    assert.deepEqual([root.prefix, root.exact], ['/', true])
    assert.equal((await root.handle(new Request('http://mail.example/'), undefined)).headers.get('location'), '/mail/')
    // a webmail at the root has nothing to redirect to; booking pages keep their own mount
    assert.deepEqual(
      (await service(built, { prefix: '/' })).svc.http?.map((m) => m.prefix),
      ['', '/book'],
    )
  })

  test('config.json carries the runtime config, follows reloads, and is served even when the app is missing', async () => {
    const missing = path.join(built, 'does-not-exist')
    const { svc, get, confDir, config } = await service(
      missing,
      {},
      'title=Example Mail\nundo_send=5s\n[csp]\nconnect=https://jmap.example\n',
    )
    await svc.start?.()
    assert.equal(svc.health?.()[0]?.ok, false)
    assert.match(svc.health?.()[0]?.detail ?? '', /no index.html/)
    const app = await get('/webmail/')
    assert.equal(app.status, 503)
    assert.match(app.headers.get('content-security-policy') ?? '', /connect-src 'self' https:\/\/jmap.example/)
    const c = await (await get('/webmail/config.json')).json()
    assert.deepEqual(c, {
      title: 'Example Mail',
      sessionUrl: '/.well-known/jmap',
      authUrl: '/auth',
      auth: 'cookie',
      undoSendMs: 5000,
      adminUrl: '/admin/',
      smime: false,
    })
    // a reload that keeps the title still changes the rest of the answer
    await writeFile(path.join(confDir, 'webmail.ini'), `[main]\nassets=${missing}\ntitle=Example Mail\nundo_send=7s\n`)
    await config.reload('webmail.ini')
    const sameTitle = (await (await get('/webmail/config.json')).json()) as {
      title: string
      undoSendMs: number
    }
    assert.deepEqual([sameTitle.title, sameTitle.undoSendMs], ['Example Mail', 7000])
    await writeFile(path.join(confDir, 'webmail.ini'), `[main]\nassets=${missing}\ntitle=Renamed\n`)
    await config.reload('webmail.ini')
    assert.equal(((await (await get('/webmail/config.json')).json()) as { title: string }).title, 'Renamed')
  })

  test('config.json and the manifest name the app after the request’s host when that is one of the server’s names', async () => {
    const { svc, mount } = await service(
      built,
      {},
      'title=Configured Mail\n',
      async (host) => host === 'tenant.example',
    )
    await svc.start?.()
    const get = (host: string, file = 'config.json', init: RequestInit = {}) =>
      mount.handle(new Request(`http://${host}/webmail/${file}`, init), undefined)
    const title = async (host: string) => ((await (await get(host)).json()) as { title: string }).title
    assert.equal(await title('tenant.example'), 'tenant.example mail')
    // a Host the server does not serve (a forged one) shows the configured title
    assert.equal(await title('mail.example'), 'Configured Mail')
    assert.equal(await title('sub.tenant.example'), 'Configured Mail')
    // the installed app is named like the tab
    const manifest = async (host: string) =>
      (await (await get(host, 'manifest.webmanifest')).json()) as { name: string; short_name: string }
    assert.equal((await manifest('tenant.example')).name, 'tenant.example mail')
    assert.equal((await manifest('mail.example')).name, 'Configured Mail')
    assert.equal((await manifest('tenant.example')).short_name, 'tenant.example')
    // each host's answer revalidates against its own ETag
    const etag = async (host: string) => (await get(host)).headers.get('etag')
    const tenant = (await etag('tenant.example')) as string
    assert.notEqual(await etag('mail.example'), tenant)
    const inm = (host: string) => get(host, 'config.json', { headers: { 'if-none-match': tenant } })
    assert.equal((await inm('tenant.example')).status, 304)
    assert.equal((await inm('mail.example')).status, 200)
  })

  test('the home-screen name is the host without its mail. or webmail. label, in the manifest and for iOS', async () => {
    const own = new Set([
      'mail.baudehlo.com',
      'harakamail.com',
      'mail.sergeant.org',
      'webmail.tenant.example',
      'mail.com',
    ])
    const { svc, mount } = await service(built, {}, 'title=Configured Mail\n', async (host) => own.has(host))
    await svc.start?.()
    const get = (host: string, file = '') => mount.handle(new Request(`http://${host}/webmail/${file}`), undefined)
    const names = async (host: string) => {
      const manifest = (await (await get(host, 'manifest.webmanifest')).json()) as { short_name: string }
      const html = await (await get(host)).text()
      const apple = /<meta name="apple-mobile-web-app-title" content="([^"]*)">/.exec(html)?.[1]
      return [manifest.short_name, apple]
    }
    assert.deepEqual(await names('mail.baudehlo.com'), ['baudehlo.com', 'baudehlo.com'])
    assert.deepEqual(await names('harakamail.com'), ['harakamail.com', 'harakamail.com'])
    assert.deepEqual(await names('mail.sergeant.org'), ['sergeant.org', 'sergeant.org'])
    assert.deepEqual(await names('webmail.tenant.example'), ['tenant.example', 'tenant.example'])
    assert.deepEqual(await names('mail.com'), ['mail.com', 'mail.com'])
    // a Host the server does not serve names nothing
    assert.deepEqual(await names('forged.example'), ['Mail', 'Mail'])
    const html = await (await get('mail.sergeant.org')).text()
    assert.equal(html.match(/apple-mobile-web-app-title/g)?.length, 1)
    assert.notEqual(
      (await get('mail.sergeant.org')).headers.get('etag'),
      (await get('harakamail.com')).headers.get('etag'),
    )
  })

  test('the S/MIME trust roots are served only when [smime] is enabled', async () => {
    const off = await service(built)
    await off.svc.start?.()
    assert.equal((await off.get('/webmail/smime-roots.pem')).status, 404)
    const on = await service(built, {}, '[smime]\nenabled=true\n')
    await on.svc.start?.()
    assert.equal(((await (await on.get('/webmail/config.json')).json()) as { smime: boolean }).smime, true)
    const roots = await on.get('/webmail/smime-roots.pem')
    assert.equal(roots.status, 200)
    assert.equal(roots.headers.get('cache-control'), 'no-cache')
    const pem = await roots.text()
    const expected = new Set([...getCACertificates('default'), ...getCACertificates('system')])
    assert.equal(pem.match(/-----BEGIN CERTIFICATE-----/g)?.length, expected.size)
    for (const cert of getCACertificates('system')) assert.ok(pem.includes(cert.trim()), 'the system store is included')
    assert.ok(getCACertificates('default').length > 100)
  })

  test('builds the app at start when asked, and reports a failed build', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'webmail-auto-'))
    try {
      const { svc, get } = await service(out, { build: true, prefix: '/mail/' })
      assert.equal((await get('/mail/')).status, 503)
      await svc.start?.()
      assert.equal(svc.health?.()[0]?.ok, true)
      assert.equal((await get('/mail/')).status, 200)
    } finally {
      await rm(out, { recursive: true, force: true })
    }
    const file = path.join(built, 'index.html')
    const { svc, logs } = await service(path.join(file, 'sub'), { build: true })
    await svc.start?.()
    assert.equal(svc.health?.()[0]?.ok, false)
    const detail = svc.health?.()[0]?.detail ?? ''
    assert.match(detail, /building it failed/)
    // a custom assets dir: the build script with that directory
    assert.ok(
      detail.endsWith(
        `; run "node ${fileURLToPath(new URL('../../src/webmail/build.ts', import.meta.url))} ${path.join(file, 'sub')}" as ${userInfo().username} (the owner of ${file}), then restart the server`,
      ),
      detail,
    )
    assert.ok(logs.some((l) => l.level === 'error'))
  })

  test('the build advice: the npm script for the package ui-dist, the build script for another directory, as its owner', () => {
    const pkg = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '')
    assert.equal(buildCommand(DEFAULT_ASSETS), `cd ${pkg} && npm run webmail:build`)
    assert.equal(buildCommand(path.join(pkg, 'ui-dist', 'webmail') + path.sep), `cd ${pkg} && npm run webmail:build`)
    const other = path.join(tmpdir(), 'elsewhere')
    assert.equal(
      buildCommand(other),
      `node ${fileURLToPath(new URL('../../src/webmail/build.ts', import.meta.url))} ${other}`,
    )
    // the owner is of the nearest directory that exists: the one the build would have written into
    const advice = buildFailed(path.join(built, 'x'), new Error("EACCES: permission denied, mkdir 'x'"))
    assert.equal(
      advice,
      `the app is not built and building it failed (EACCES: permission denied, mkdir 'x'); run "node ${fileURLToPath(new URL('../../src/webmail/build.ts', import.meta.url))} ${path.join(built, 'x')}" as ${userInfo().username} (the owner of ${built}), then restart the server`,
    )
    // another user's directory names that user; a uid without a name is named by number
    assert.match(buildFailed('/', new Error('EACCES')), /as root \(the owner of \/\), then restart the server$/)
    assert.equal(userNameOf(999999999), 'uid 999999999')
  })

  test('a load while a rebuild swaps the app in reads one whole build, and the old one goes', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'webmail-swap-'))
    const out = path.join(tmp, 'ui-dist')
    try {
      await buildUi({ outDir: out, minify: false })
      for (let round = 0; round < 2; round++) {
        let building = true
        const rebuilt = buildUi({ outDir: out, minify: false }).finally(() => {
          building = false
        })
        try {
          while (building) {
            const assets = await loadAssets(out)
            const index = new TextDecoder().decode(assets.get('index.html')?.body)
            const script = /src="\.\/(assets\/app-[A-Z0-9]+\.js)"/.exec(index)?.[1] as string
            assert.ok(assets.has(script), `${script} missing beside its index.html`)
          }
        } finally {
          await rebuilt
        }
      }
      assert.deepEqual(await readdir(tmp), ['ui-dist'])
      // a directory that stays missing, or is not one, still fails the load
      await assert.rejects(loadAssets(path.join(tmp, 'gone')), { code: 'ENOENT' })
      await assert.rejects(loadAssets(path.join(out, 'index.html')), { code: 'ENOTDIR' })
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('rebuilds at start when the sources are newer than the built app', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'webmail-stale-'))
    try {
      await buildUi({ outDir: out, minify: false })
      const index = path.join(out, 'index.html')
      assert.equal(await uiIsStale(out), false)
      await utimes(index, new Date(0), new Date(0))
      assert.equal(await uiIsStale(out), true)
      const { svc, logs } = await service(out, { build: true })
      await svc.start?.()
      assert.ok(logs.some((l) => String(l.msg).includes('building the app')))
      assert.equal(await uiIsStale(out), false)
    } finally {
      await rm(out, { recursive: true, force: true })
    }
  })

  test('the default assets directory is the package ui-dist', async () => {
    assert.match(DEFAULT_ASSETS, /packages[/\\]kernel[/\\]suite[/\\]ui-dist[/\\]webmail[/\\]?$/)
    const { svc } = await service('', { build: false })
    await svc.start?.()
    assert.equal(svc.health?.()[0]?.name, 'webmail')
  })

  test('the build CLI writes into the given directory', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'webmail-cli-'))
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [
        fileURLToPath(new URL('../../src/webmail/build.ts', import.meta.url)),
        out,
      ])
      assert.match(stdout, /^built assets\/app-/)
      assert.ok((await readFile(path.join(out, 'index.html'), 'utf8')).includes('./assets/app-'))
    } finally {
      await rm(out, { recursive: true, force: true })
    }
  })
  test('the server root redirects to the webmail; every other mount and host name keeps its paths', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'webmail-root-'))
    const accounts = path.join(dir, 'accounts.json')
    await writeFile(
      accounts,
      JSON.stringify({ accounts: [{ login: 'alice@example.test', password: 'alice-password' }] }),
    )
    const start = async (services: string[]) => {
      const server = await createServer({
        config: {
          services,
          me: 'mail.example.test',
          http: { main: { host: '127.0.0.1', port: 0 } },
          auth: {
            main: { scrypt_cost: 10, scram_iterations: 4096 },
            directory: { path: path.join(dir, `${services.length}.sqlite`) },
            bootstrap: { accounts, operator: 'root@example.test', password: 'root-password-1' },
          },
          autoconfig: { mta_sts: { mode: 'enforce' } },
          webmail: { main: { assets: built } },
        },
        log: { sinks: [{ format: 'json', write: () => {} }] },
      })
      await server.listen()
      return server
    }
    const ask = (server: Server, p: string, host = 'mail.example.test', method = 'GET') =>
      new Promise<{ status: number; location: string | undefined; body: string }>((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port: server.http?.port, path: p, method, headers: { host } },
          (res) => {
            let body = ''
            res.setEncoding('utf8')
            res.on('data', (c: string) => {
              body += c
            })
            res.on('end', () => resolve({ status: res.statusCode as number, location: res.headers.location, body }))
          },
        )
        req.on('error', reject)
        req.end()
      })
    const base = ['auth', 'autoconfig']
    const without = await start(base)
    const withWebmail = await start([...base, 'webmail'])
    try {
      assert.equal((await ask(without, '/')).status, 404)
      for (const p of ['/', '/?next=https://evil.example/']) {
        const r = await ask(withWebmail, p)
        assert.equal(r.status, 302, p)
        assert.equal(r.location, '/webmail/', p)
      }
      assert.equal((await ask(withWebmail, '/', 'mail.example.test', 'HEAD')).status, 302)
      assert.equal((await ask(withWebmail, '/', 'mail.example.test', 'POST')).status, 405)
      assert.equal((await ask(withWebmail, '/webmail/')).status, 200)
      for (const p of ['/x', '/index.html', '//webmail/', '/.well-known/acme-challenge/t'])
        assert.equal((await ask(withWebmail, p)).status, 404, p)
      const policy = await ask(withWebmail, '/.well-known/mta-sts.txt', 'mta-sts.example.test')
      assert.equal(policy.status, 200)
      assert.match(policy.body, /^version: STSv1\r?\nmode: enforce/)
      assert.equal((await ask(withWebmail, '/mobileconfig?email=alice%40example.test')).status, 200)
      assert.equal((await ask(withWebmail, '/api/v1/livez')).status, (await ask(without, '/api/v1/livez')).status)
    } finally {
      await withWebmail.close()
      await without.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

test('assetName maps URL paths safely', () => {
  assert.equal(assetName('/'), 'index.html')
  assert.equal(assetName(''), 'index.html')
  assert.equal(assetName('/assets//app.js'), 'assets/app.js')
  assert.equal(assetName('/a%20b.txt'), 'a b.txt')
  assert.equal(assetName('/./x'), undefined)
})

test('pickEncoding follows q-values and what the asset has', () => {
  const big = asset('a.js', new TextEncoder().encode('x'.repeat(4000)))
  const small = asset('b.js', new TextEncoder().encode('x'))
  const png = asset('c.png', new Uint8Array(4000))
  assert.equal(pickEncoding(null, big), undefined)
  assert.equal(pickEncoding('gzip, br', big), 'br')
  assert.equal(pickEncoding('br;q=0, gzip;q=0.5', big), 'gzip')
  assert.equal(pickEncoding('*', big), 'br')
  assert.equal(pickEncoding('identity', big), undefined)
  assert.equal(pickEncoding('gzip;q=bogus', big), undefined)
  assert.equal(pickEncoding('br', small), undefined)
  assert.equal(pickEncoding('br', png), undefined)
  assert.equal(asset('x.unknown', new Uint8Array(1)).type, 'application/octet-stream')
  assert.equal(asset('assets/app-ABCDEFGH.js', new Uint8Array(1)).immutable, true)
  assert.equal(asset('index.html', new Uint8Array(1)).immutable, false)
})

test('the image proxy answers under the mount, and counts the client address', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'webmail-img-'))
  try {
    const { svc, mount } = await service(dir, { build: false })
    const proxy = svc.provides?.find((p) => p.ref.id === 'webmail.image-proxy')?.impl as { sign(u: string): string }
    assert.match(proxy.sign('https://t.example/a.png'), /^\/webmail\/image\//)
    const unsigned = await mount.handle(new Request('http://mail.example/webmail/image/AAAA/aHR0cHM'), undefined, {
      ip: '192.0.2.1',
    } as never)
    assert.equal(unsigned.status, 403)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('config helpers', () => {
  const c = {
    main: {
      title: 'T',
      session_url: '/s',
      auth_url: '/a',
      auth: 'basic' as const,
      undo_send: 0,
      admin_url: '',
      assets: '',
    },
    csp: { connect: [] as string[] },
    smime: { enabled: true },
    images: { allow: [] as string[] },
  }
  assert.deepEqual(runtimeConfig(c), {
    title: 'T',
    sessionUrl: '/s',
    authUrl: '/a',
    auth: 'basic',
    undoSendMs: 0,
    adminUrl: '',
    smime: true,
  })
  assert.match(appCsp(c), /connect-src 'self';/)
  assert.ok('main' in webmailConfigShape)
})
