import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { gunzipSync, brotliDecompressSync } from 'node:zlib'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, type LogRecord } from 'haraka/core'
import type { HarakaService, HttpMount, ServiceContext } from 'haraka'
import { buildCommand, buildFailed, buildUi, userNameOf } from '../../src/admin-ui/build.ts'
import { adminConfigShape, appCsp, runtimeConfig } from '../../src/admin-ui/config.ts'
import { adminUiService, DEFAULT_ASSETS, service as defaultService } from '../../src/admin-ui/index.ts'
import { asset, assetName, loadAssets, pickEncoding } from '../../src/admin-ui/static.ts'

/** Config directories made by `service()`, removed after the suite. */
const confDirs: string[] = []
after(async () => {
  for (const d of confDirs) await rm(d, { recursive: true, force: true })
})

async function service(
  dir: string,
  opts: Parameters<typeof adminUiService>[0] = {},
  ini = '',
  ownHost?: ServiceContext['ownHost'],
) {
  const logs: LogRecord[] = []
  const log = createLogger({ sinks: [{ format: 'json', write: (r) => void logs.push(r) }] }, { scope: 'boot' })
  const confDir = await mkdtemp(path.join(tmpdir(), 'admin-ui-conf-'))
  confDirs.push(confDir)
  await writeFile(path.join(confDir, 'admin.ini'), `[main]\nassets=${dir}\n${ini}`)
  const config = createConfigLoader({ kind: 'directory', dir: confDir, watch: false }, log)
  const ctx = {
    config,
    log,
    services: undefined,
    kernel: undefined,
    signal: undefined,
    ...(ownHost ? { ownHost } : {}),
  } as unknown as ServiceContext
  const svc: HarakaService = await adminUiService(opts)(ctx)
  const mount = svc.http?.[0] as HttpMount
  const get = (p: string, init: RequestInit = {}) =>
    mount.handle(new Request(`http://mail.example${p}`, init), undefined)
  return { svc, mount, get, logs, confDir, config }
}

describe('admin UI service', () => {
  let built: string
  before(async () => {
    built = await mkdtemp(path.join(tmpdir(), 'admin-ui-build-'))
    const r = await buildUi({ outDir: built, minify: false })
    assert.match(r.script, /^assets\/app-[A-Z0-9]+\.js$/)
    assert.ok(r.bytes > 10_000)
  })
  after(() => rm(built, { recursive: true, force: true }))

  test('serves the app with security headers, caching, ETags and compression', async () => {
    const { svc, mount, get, logs } = await service(built)
    assert.equal(mount.prefix, '/admin')
    assert.equal(mount.auth, 'none')
    await svc.start?.()
    assert.deepEqual(svc.health?.(), [{ name: 'admin-ui', ok: true }])
    assert.ok(logs.every((l) => l.scope === 'boot'))
    const index = await get('/admin/')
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
    const js = await get(`/admin/${script}`, { headers: { 'accept-encoding': 'gzip, br;q=1' } })
    assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.equal(js.headers.get('content-encoding'), 'br')
    const plain = await readFile(path.join(built, script))
    assert.deepEqual(brotliDecompressSync(Buffer.from(await js.arrayBuffer())), plain)
    const gz = await get(`/admin/${script}`, { headers: { 'accept-encoding': 'br;q=0, gzip' } })
    assert.equal(gz.headers.get('content-encoding'), 'gzip')
    assert.deepEqual(gunzipSync(Buffer.from(await gz.arrayBuffer())), plain)
    const etag = js.headers.get('etag') as string
    const again = await get(`/admin/${script}`, { headers: { 'if-none-match': `W/${etag}, "other"` } })
    assert.equal(again.status, 304)
    const head = await get('/admin/favicon.svg', { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-type'), 'image/svg+xml')
    assert.equal(await head.text(), '')
  })

  test('redirects, refuses odd paths and methods, 404s unknown files', async () => {
    const { svc, get } = await service(built)
    await svc.start?.()
    const r = await get('/admin?x=1')
    assert.equal(r.status, 308)
    assert.equal(r.headers.get('location'), '/admin/?x=1')
    assert.equal((await get('/admin/../etc/passwd')).status, 404)
    assert.equal((await get('/adminx')).status, 404)
    for (const p of ['/admin/%2e%2e%2fsecret', '/admin/a%00b', '/admin/a%5Cb', '/admin/.env', '/admin/%E0%A4%A']) {
      assert.equal((await get(p)).status, 400, p)
    }
    assert.equal((await get('/admin/nope.js')).status, 404)
    const post = await get('/admin/', { method: 'POST', body: 'x' })
    assert.equal(post.status, 405)
    assert.equal(post.headers.get('allow'), 'GET, HEAD')
  })

  test('config.json carries the runtime config, follows reloads, and is served even when the app is missing', async () => {
    const missing = path.join(built, 'does-not-exist')
    const { svc, get, confDir, config } = await service(
      missing,
      {},
      'title=Example Admin\napi_url=/api/v2\n[csp]\nconnect=https://api.example\n',
    )
    await svc.start?.()
    assert.equal(svc.health?.()[0]?.ok, false)
    assert.match(svc.health?.()[0]?.detail ?? '', /no index.html/)
    const app = await get('/admin/')
    assert.equal(app.status, 503)
    assert.match(app.headers.get('content-security-policy') ?? '', /connect-src 'self' https:\/\/api.example/)
    const c = await (await get('/admin/config.json')).json()
    assert.deepEqual(c, { title: 'Example Admin', authUrl: '/auth', apiUrl: '/api/v2', webmailUrl: '/webmail/' })
    // a reload that keeps the title still changes the rest of the answer
    await writeFile(
      path.join(confDir, 'admin.ini'),
      `[main]\nassets=${missing}\ntitle=Example Admin\napi_url=/api/v3\n`,
    )
    await config.reload('admin.ini')
    const sameTitle = (await (await get('/admin/config.json')).json()) as { title: string; apiUrl: string }
    assert.deepEqual([sameTitle.title, sameTitle.apiUrl], ['Example Admin', '/api/v3'])
    await writeFile(path.join(confDir, 'admin.ini'), `[main]\nassets=${missing}\ntitle=Renamed\n`)
    await config.reload('admin.ini')
    assert.equal(((await (await get('/admin/config.json')).json()) as { title: string }).title, 'Renamed')
  })

  test('config.json names the app after the request’s host when that is one of the server’s names', async () => {
    const { mount } = await service(built, {}, 'title=Configured Admin\n', async (host) => host === 'tenant.example')
    const titled = async (host: string) =>
      (
        (await (await mount.handle(new Request(`http://${host}/admin/config.json`), undefined)).json()) as {
          title: string
        }
      ).title
    assert.equal(await titled('tenant.example'), 'tenant.example admin')
    assert.equal(await titled('mail.example'), 'Configured Admin')
    assert.equal(await titled('sub.tenant.example'), 'Configured Admin')
  })

  test('builds the app at start when asked, and reports a failed build', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'admin-ui-auto-'))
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
        `; run "node ${fileURLToPath(new URL('../../src/admin-ui/build.ts', import.meta.url))} ${path.join(file, 'sub')}" as ${userInfo().username} (the owner of ${file}), then restart the server`,
      ),
      detail,
    )
    assert.ok(logs.some((l) => l.level === 'error'))
  })

  test('the build advice: the npm script for the package ui-dist, the build script for another directory, as its owner', () => {
    const pkg = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '')
    assert.equal(buildCommand(DEFAULT_ASSETS), `cd ${pkg} && npm run admin-ui:build`)
    assert.equal(buildCommand(path.join(pkg, 'ui-dist', 'admin-ui') + path.sep), `cd ${pkg} && npm run admin-ui:build`)
    const other = path.join(tmpdir(), 'elsewhere')
    assert.equal(
      buildCommand(other),
      `node ${fileURLToPath(new URL('../../src/admin-ui/build.ts', import.meta.url))} ${other}`,
    )
    // the owner is of the nearest directory that exists: the one the build would have written into
    const advice = buildFailed(path.join(built, 'x'), new Error("EACCES: permission denied, mkdir 'x'"))
    assert.equal(
      advice,
      `the app is not built and building it failed (EACCES: permission denied, mkdir 'x'); run "node ${fileURLToPath(new URL('../../src/admin-ui/build.ts', import.meta.url))} ${path.join(built, 'x')}" as ${userInfo().username} (the owner of ${built}), then restart the server`,
    )
    // another user's directory names that user; a uid without a name is named by number
    assert.match(buildFailed('/', new Error('EACCES')), /as root \(the owner of \/\), then restart the server$/)
    assert.equal(userNameOf(999999999), 'uid 999999999')
  })

  test('a load while a rebuild swaps the app in reads one whole build, and the old one goes', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'admin-ui-swap-'))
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

  test('the default assets directory is the package ui-dist', async () => {
    assert.match(DEFAULT_ASSETS, /packages[/\\]kernel[/\\]suite[/\\]ui-dist[/\\]admin-ui[/\\]?$/)
    const { svc } = await service('', { build: false })
    await svc.start?.()
    assert.equal(svc.health?.()[0]?.name, 'admin-ui')
  })

  test('the build CLI writes into the given directory', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'admin-ui-cli-'))
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [
        fileURLToPath(new URL('../../src/admin-ui/build.ts', import.meta.url)),
        out,
      ])
      assert.match(stdout, /^built assets\/app-/)
      assert.ok((await readFile(path.join(out, 'index.html'), 'utf8')).includes('./assets/app-'))
    } finally {
      await rm(out, { recursive: true, force: true })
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

test('config helpers', () => {
  const c = {
    main: { title: 'T', auth_url: '/a', api_url: '/api', webmail_url: '', assets: '' },
    csp: { connect: [] as string[] },
  }
  assert.deepEqual(runtimeConfig(c), { title: 'T', authUrl: '/a', apiUrl: '/api', webmailUrl: '' })
  const csp = appCsp(c)
  assert.match(csp, /connect-src 'self';/)
  assert.match(csp, /style-src 'self';/)
  assert.doesNotMatch(csp, /unsafe/)
  assert.ok('main' in adminConfigShape)
  assert.equal(typeof defaultService, 'function')
})
