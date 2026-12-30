import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { after, before, describe, it } from 'node:test'
import {
  type AdminRoute,
  adminRoutesExtensionPoint,
  createServer,
  definePlugin,
  type HttpMount,
  httpDispatchRef,
  type OperatorAuth,
  operatorAuthRef,
  type Server,
  type SetupEnv,
} from 'haraka'
import type { HarakaExtension } from 'haraka/extension'
import { queueStoresExtensionPoint } from 'haraka/queue'
import { saslMechanismsExtensionPoint } from 'haraka/sasl'
import type { LogRecord, LogSink } from 'haraka/core'

/** Verifies docs/guide/plugins/extending-the-api.md: the example install runs, and every rule the page states holds. */

const example = path.join(import.meta.dirname, 'extending-the-api')
const page = path.join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  'docs',
  'guide',
  'plugins',
  'extending-the-api.md',
)

const text = (res: Response) => res.text()

function sink(): LogSink & { records: LogRecord[] } {
  const records: LogRecord[] = []
  return { format: 'json', records, write: (r) => void records.push(r) }
}

/** A dir-mode server sets these to its root and keeps the first one for every later server of the process. */
const forgetRoot = () => {
  delete process.env.HARAKA
  delete process.env.HARAKA_TEST_ROOT
}

/** Bodies the example install returned, by request line: the page's `json` blocks must match them. */
const served = new Map<string, unknown>()

describe('the example install', () => {
  let root: string
  let server: Server
  let base: string
  const token = 'sekrit'
  const get = async (p: string, auth = true, init: RequestInit = {}) => {
    const res = await fetch(base + p, { ...init, headers: auth ? { authorization: `Bearer ${token}` } : {} })
    const body = await res.text()
    const key = `${init.method ?? 'GET'} ${p}`
    if (res.ok && res.headers.get('content-type')?.includes('json') && !served.has(key))
      served.set(key, JSON.parse(body))
    return { status: res.status, body }
  }

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'extending-the-api-'))
    fs.cpSync(path.join(example, 'config'), path.join(root, 'config'), { recursive: true })
    fs.cpSync(path.join(example, 'plugins'), path.join(root, 'plugins'), { recursive: true })
    fs.cpSync(path.join(example, 'services'), path.join(root, 'services'), { recursive: true })
    fs.writeFileSync(path.join(root, 'config', 'me'), 'mail.example.com\n')
    fs.writeFileSync(path.join(root, 'config', 'log.ini'), '[main]\nlevel=emerg\n')
    fs.writeFileSync(path.join(root, 'config', 'http.ini'), `[main]\nport=0\n[admin]\ntoken=${token}\n`)
    server = await createServer({ config: { dir: path.join(root, 'config'), watch: false } })
    await server.listen()
    base = `http://127.0.0.1:${server.http?.port}`
  })
  after(async () => {
    await server.close()
    forgetRoot()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('serves the plugin route with the admin token only', async () => {
    assert.deepEqual(await get('/api/v1/x/hello/Ann'), { status: 200, body: '{"message":"Hello, Ann"}' })
    assert.equal((await get('/api/v1/x/hello/Ann', false)).status, 401)
    assert.deepEqual(await get('/api/v1/x/echo', true, { method: 'POST', body: '{"a":1}' }), {
      status: 201,
      body: '{"a":1}',
    })
  })

  it('counts calls in the metrics under the haraka_ prefix', async () => {
    const metrics = (await get('/api/v1/metrics', false)).body
    assert.match(metrics, /^haraka_hello_api_calls_total\{name="Ann"\} 1$/m)
    assert.match(metrics, /^haraka_http_requests_total\{mount="\/api\/v1",method="GET",status="200"\} \d+$/m)
  })

  it('serves a public mount and an operator mount from config/services', async () => {
    assert.deepEqual(await get('/hello', false), { status: 200, body: '{"hello":"world"}' })
    assert.equal((await get('/api/v2/x/ping', false)).status, 401)
    assert.deepEqual(await get('/api/v2/x/ping'), { status: 200, body: '{"path":"/api/v2/x/ping"}' })
  })

  it('a config reload reaches the route; the route list stays until a restart', async () => {
    fs.writeFileSync(path.join(root, 'config', 'hello_api.ini'), '[main]\ngreeting = Bonjour\n')
    await server.reload()
    assert.equal((await get('/api/v1/x/hello/Ann')).body, '{"message":"Bonjour, Ann"}')
    fs.writeFileSync(path.join(root, 'config', 'plugins'), '\n')
    await server.reload()
    assert.equal((await get('/api/v1/x/hello/Ann')).status, 200)
  })
  it('the page shows only code and output that exist: files of the example, and what the install answered', () => {
    const files = new Map<string, string>()
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(file)
        else files.set(fs.readFileSync(file, 'utf8').trimEnd(), path.relative(example, file))
      }
    }
    walk(example)
    const blocks = [...fs.readFileSync(page, 'utf8').matchAll(/^```(\w+)\n([\s\S]*?)\n```$/gm)].map((m) => ({
      lang: m[1] as string,
      code: m[2] as string,
    }))
    for (const { lang, code } of blocks) {
      if (['ts', 'ini', 'text'].includes(lang)) assert.ok(files.has(code), `no example file holds:\n${code}`)
      if (lang === 'json')
        assert.ok(
          [...served.values()].some((v) => isDeepStrictEqual(v, JSON.parse(code))),
          `nothing answered ${code}`,
        )
      if (lang === 'sh')
        for (const [, url] of code.matchAll(/http:\/\/127\.0\.0\.1:8080(\S+)/g))
          assert.ok(
            [...served.keys()].some((k) => k.endsWith(` ${url}`)),
            `the install did not serve ${url}`,
          )
    }
    assert.ok(blocks.length > 0, 'no fenced block found')
  })
})

const routes = (...add: AdminRoute[]) =>
  definePlugin({
    name: 'rules',
    extends: ['haraka'],
    setup(env) {
      for (const route of add) env.extensionPoint(adminRoutesExtensionPoint).add(route)
    },
  })

const admin = (
  method: AdminRoute['method'],
  p: string,
  body: string,
  scope: AdminRoute['scope'] = 'operator',
): AdminRoute => ({
  method,
  path: p,
  scope,
  handle: () => new Response(body),
})

describe('the rules of admin routes', () => {
  let server: Server
  let base: string
  let aborted = false
  const log = sink()
  const web: OperatorAuth = {
    verifyRequest: async (request) => {
      const role = request.headers.get('x-role')
      if (role === null) return { ok: false, response: new Response('', { status: 401 }) }
      return { ok: true, principal: { name: 'p', roles: [role] } }
    },
  }
  /** A mount: the longest prefix beats an admin route below it. */
  const extension: HarakaExtension = {
    name: 'rules',
    boot: () => ({
      clash: () => ({
        name: 'clash',
        http: [{ prefix: '/api/v1/clash', auth: 'none', handle: async () => new Response('the mount') }],
      }),
    }),
  }

  before(async () => {
    const plugin = routes(
      admin('GET', '/x/hello', 'hello'),
      admin('GET', '/x/Case', 'case'),
      {
        method: 'GET',
        path: '/x/item/:id',
        scope: 'operator',
        handle: (_request, params) => new Response(`item ${params.id}`),
      },
      admin('GET', '/queue/stats', 'plugin'),
      admin('GET', '/x/dup', 'first'),
      admin('GET', '/x/dup', 'second'),
      admin('GET', '/clash/sub', 'the route'),
      admin('GET', '/x/user', 'user', 'user'),
      admin('POST', '/x/mixed', 'post'),
      admin('GET', '/x/mixed', 'get'),
      {
        method: 'GET',
        path: '/x/boom',
        scope: 'operator',
        handle: () => {
          throw new Error('bang')
        },
      },
      {
        method: 'POST',
        path: '/x/size',
        scope: 'operator',
        handle: async (request) => new Response(String((await request.arrayBuffer()).byteLength)),
      },
      {
        method: 'GET',
        path: '/x/stream',
        scope: 'operator',
        handle(request) {
          request.signal.addEventListener('abort', () => {
            aborted = true
          })
          return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('first')) }))
        },
      },
    )
    server = await createServer({
      config: {
        http: { main: { port: 0, access_log: true } },
        log: { main: { level: 'info' } },
        plugins: ['rules'],
        services: ['clash'],
      },
      plugins: [plugin],
      extensions: [extension],
      services: [{ ref: operatorAuthRef, impl: web }],
      log: { sinks: [log], level: 'info' },
    })
    await server.listen()
    base = `http://127.0.0.1:${server.http?.port}/api/v1`
  })
  after(() => server.close())

  const call = (p: string, init: RequestInit = {}, auth = true) =>
    fetch(base + p, {
      ...init,
      headers: { ...(auth ? { authorization: `Bearer ${server.adminToken}` } : {}), ...(init.headers as object) },
    })

  it('matches the path: trailing slash and query are ignored, the case counts, a parameter is one decoded segment', async () => {
    assert.equal(await text(await call('/x/hello/')), 'hello')
    assert.equal(await text(await call('/x/hello?a=1')), 'hello')
    assert.equal((await call('/X/hello')).status, 404)
    assert.equal(await text(await call('/x/Case')), 'case')
    assert.equal((await call('/x/case')).status, 404)
    assert.equal(await text(await call('/x/item/a%2Fb')), 'item a/b')
    assert.equal((await call('/x/item/')).status, 404)
    assert.equal((await call('/x/item/1/2')).status, 404)
    assert.equal((await call('/x/item/%ZZ')).status, 404)
  })

  it('the first route of a path and method wins: core, then plugins in setup order', async () => {
    assert.equal(await text(await call('/x/dup')), 'first')
    assert.equal((await call('/queue/stats')).status, 503, 'the core route answers, not the plugin')
    assert.equal(await text(await call('/x/mixed')), 'get')
    assert.equal(await text(await call('/x/mixed', { method: 'POST' })), 'post')
  })

  it('a service mount below /api/v1 takes the paths of a route with the same prefix', async () => {
    assert.equal(await text(await call('/clash/sub', {}, false)), 'the mount')
  })

  it('scope does not change who may call: operator credentials are always asked', async () => {
    assert.equal((await call('/x/user', {}, false)).status, 401)
    assert.equal(await text(await call('/x/user')), 'user')
  })

  it('an operator web sign-in is accepted as the token is; any other role is refused', async () => {
    const as = (role: string) => call('/x/hello', { headers: { 'x-role': role, cookie: 's=1' } }, false)
    assert.equal((await as('operator')).status, 200)
    assert.equal((await as('user')).status, 403)
  })

  it('answers HEAD, OPTIONS and a wrong method with 405, and sends no CORS headers', async () => {
    for (const method of ['HEAD', 'OPTIONS', 'POST']) {
      const res = await call('/x/hello', { method, headers: { origin: 'https://app.example' } })
      assert.equal(res.status, 405, method)
      assert.equal(res.headers.get('access-control-allow-origin'), null, method)
    }
  })

  it('reads at most 1 MiB of body, and a handler that throws answers 500 internal error', async () => {
    const size = (n: number) => call('/x/size', { method: 'POST', body: new Uint8Array(n) })
    assert.equal(await text(await size(1 << 20)), String(1 << 20))
    assert.equal((await size((1 << 20) + 1)).status, 413)
    const boom = await call('/x/boom')
    assert.deepEqual([boom.status, await boom.text()], [500, 'internal error\n'])
    const failure = log.records.find((r) => r.msg.includes('GET /api/v1/x/boom failed: bang'))
    assert.equal(failure?.level, 'error')
  })

  it('adds nosniff and no-framing headers a handler may override', async () => {
    const res = await call('/x/hello')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('x-frame-options'), 'DENY')
  })

  it('logs each request when http.ini access_log is on, and counts them under the mount /api/v1', async () => {
    await call('/x/hello')
    assert.ok(log.records.some((r) => /^GET \/api\/v1\/x\/hello 200 ms=/.test(r.msg)))
    const metrics = await text(await call('/metrics', {}, false))
    assert.match(metrics, /^haraka_http_requests_total\{mount="\/api\/v1",method="GET",status="200"\} \d+$/m)
  })

  it('streams a body, and aborts the request signal when the client leaves', async () => {
    const controller = new AbortController()
    const res = await call('/x/stream', { signal: controller.signal })
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'first')
    controller.abort()
    for (let i = 0; i < 100 && !aborted; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(aborted, true)
  })
})

describe('the rules of mounts', () => {
  let server: Server
  let base: string
  const seen: string[] = []
  const mount = (prefix: string, extra: Partial<HttpMount> = {}): HttpMount => ({
    prefix,
    auth: 'none',
    handle: async (request) => {
      seen.push(request.method)
      return new Response(
        `${prefix} ${new URL(request.url).pathname} ${(await request.arrayBuffer().catch(() => new ArrayBuffer(0))).byteLength}`,
      )
    },
    ...extra,
  })
  const extension: HarakaExtension = {
    name: 'mounts',
    boot: () => ({
      mounts: () => ({
        name: 'mounts',
        http: [
          mount('/m'),
          mount('/m/inner'),
          mount('/m/big', { maxBodyBytes: 4 << 20 }),
          mount('/only', { exact: true }),
          mount('/m/op', { auth: 'operator' }),
        ],
      }),
    }),
  }
  before(async () => {
    server = await createServer({
      config: { http: { main: { port: 0 } }, log: { main: { level: 'emerg' } }, services: ['mounts'] },
      extensions: [extension],
    })
    await server.listen()
    base = `http://127.0.0.1:${server.http?.port}`
  })
  after(() => server.close())

  it('the longest prefix wins, at a path-segment boundary', async () => {
    assert.equal(await text(await fetch(`${base}/m/x`)), '/m /m/x 0')
    assert.equal(await text(await fetch(`${base}/m/inner/x`)), '/m/inner /m/inner/x 0')
    assert.equal((await fetch(`${base}/mx`)).status, 404)
  })

  it('exact answers its own path only', async () => {
    assert.equal(await text(await fetch(`${base}/only`)), '/only /only 0')
    assert.equal((await fetch(`${base}/only/x`)).status, 404)
  })

  it('operator asks for the admin token; none asks for nothing', async () => {
    assert.equal((await fetch(`${base}/m/op/x`)).status, 401)
    const ok = await fetch(`${base}/m/op/x`, { headers: { authorization: `Bearer ${server.adminToken}` } })
    assert.equal(await text(ok), '/m/op /m/op/x 0')
  })

  it('reads 1 MiB of body unless the mount raises maxBodyBytes', async () => {
    const post = (p: string, n: number) => fetch(base + p, { method: 'POST', body: new Uint8Array(n) })
    assert.equal((await post('/m/x', (1 << 20) + 1)).status, 413)
    assert.equal(await text(await post('/m/big/x', 2 << 20)), `/m/big /m/big/x ${2 << 20}`)
  })

  it('gets every method, preflight included, and answers it itself', async () => {
    await fetch(`${base}/m/x`, { method: 'OPTIONS' })
    assert.ok(seen.includes('OPTIONS'))
  })
})

describe('where a route is served', () => {
  it('runs without a listener when http.ini [main] enabled is false: only in-process callers reach it', async () => {
    const server = await createServer({
      config: { http: { main: { enabled: false } }, log: { main: { level: 'emerg' } }, plugins: ['rules'] },
      plugins: [routes(admin('GET', '/x/hello', 'hello'))],
    })
    try {
      assert.equal(server.http, null)
      const dispatch = server.services.get(httpDispatchRef)
      const request = (headers: Record<string, string>) =>
        dispatch(new Request('http://localhost/api/v1/x/hello', { headers }))
      assert.equal(await text(await request({ authorization: `Bearer ${server.adminToken}` })), 'hello')
      assert.equal((await request({})).status, 401)
    } finally {
      await server.close()
    }
  })

  it('the plain-HTTP redirect listener sends admin routes to https', async () => {
    const server = await createServer({
      config: {
        smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
        http: { main: { port: 0 }, redirect: { enabled: true, port: 0 } },
        log: { main: { level: 'emerg' } },
        plugins: ['rules'],
      },
      plugins: [routes(admin('GET', '/x/hello', 'hello'))],
    })
    try {
      await server.listen()
      const res = await fetch(`http://127.0.0.1:${server.httpRedirect?.port}/api/v1/x/hello`, { redirect: 'manual' })
      assert.equal(res.status, 301)
    } finally {
      await server.close()
    }
  })
  it('a plugin logs through env.log: scope boot, origin the plugin', async () => {
    const lines = sink()
    const plugin = definePlugin({
      name: 'logs',
      extends: ['haraka'],
      setup(env) {
        env.extensionPoint(adminRoutesExtensionPoint).add({
          method: 'GET',
          path: '/x/log',
          scope: 'operator',
          handle: () => {
            env.log.info('from the route')
            return new Response('ok')
          },
        })
      },
    })
    const server = await createServer({
      config: { http: { main: { enabled: false } }, plugins: ['logs'] },
      plugins: [plugin],
      log: { sinks: [lines], level: 'info' },
    })
    try {
      const request = new Request('http://localhost/api/v1/x/log', {
        headers: { authorization: `Bearer ${server.adminToken}` },
      })
      await server.services.get(httpDispatchRef)(request)
      const line = lines.records.find((r) => r.msg === 'from the route')
      assert.deepEqual([line?.scope, line?.origin], ['boot', 'logs'])
    } finally {
      await server.close()
    }
  })
})

describe('what a plugin cannot do', () => {
  const quiet = { http: { main: { enabled: false } }, log: { main: { level: 'emerg' } } }
  const start = (def: ReturnType<typeof definePlugin>) =>
    createServer({ config: { ...quiet, plugins: [def.name] }, plugins: [def] })

  it('needs extends: ["haraka"] to add a route', async () => {
    const plugin = definePlugin({
      name: 'no_extends',
      setup: (env) => void env.extensionPoint(adminRoutesExtensionPoint),
    })
    await assert.rejects(start(plugin), { code: 'EXTENSION_POINT_DENIED' })
  })

  it('finds no extension point for SASL mechanisms or queue stores: the server publishes none', async () => {
    const wants = (name: string, use: (env: SetupEnv<unknown>) => unknown) =>
      definePlugin({ name, extends: ['haraka'], setup: (env) => void use(env) })
    const sasl = wants('wants_sasl', (env) => env.extensionPoint(saslMechanismsExtensionPoint))
    const queue = wants('wants_queue', (env) => env.extensionPoint(queueStoresExtensionPoint))
    for (const plugin of [sasl, queue]) await assert.rejects(start(plugin), { code: 'EXTENSION_POINT_MISSING' })
  })

  it('a v3 plugin gets no init_http hook and no server.http', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'extending-the-api-v3-'))
    forgetRoot()
    try {
      const write = (file: string, content: string) => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
        fs.writeFileSync(path.join(root, file), content)
      }
      write('config/me', 'mail.example.com\n')
      write('config/plugins', 'old_http\n')
      write('config/services', 'smtp\n')
      write('config/smtp.ini', '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n')
      write('config/http.ini', '[main]\nport=0\n')
      write('config/log.ini', '[main]\nlevel=emerg\n')
      write(
        'plugins/old_http.js',
        `const seen = (what) => require('node:fs').appendFileSync(process.env.HARAKA + '/seen', what + '\\n')
exports.register = function () {
  this.register_hook('init_http', 'on_http')
}
exports.on_http = function (next) {
  seen('init_http')
  next()
}
exports.hook_init_master = function (next, server) {
  seen('init_master http=' + typeof server.http)
  next()
}
`,
      )
      const server = await createServer({ config: { dir: path.join(root, 'config'), watch: false } })
      await server.listen()
      await server.close()
      forgetRoot()
      assert.equal(fs.readFileSync(path.join(root, 'seen'), 'utf8'), 'init_master http=undefined\n')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
