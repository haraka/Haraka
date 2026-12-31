import assert from 'node:assert/strict'
import http from 'node:http'
import tls from 'node:tls'
import { after, before, describe, it } from 'node:test'
import {
  clockServiceRef,
  createServer,
  createServiceRef,
  definePlugin,
  httpDispatchRef,
  type OperatorAuth,
  operatorAuthRef,
} from 'haraka'
import { adminRoutesExtensionPoint } from '../src/server.ts'
import { Client, memoryQueue, type Started, start, tlsCert, tlsKey } from './support.ts'

const queue = memoryQueue()
const shutdown: Record<string, unknown> = {}
const routes = definePlugin({
  name: 'routes',
  extends: ['haraka'],
  setup(env) {
    const ref = createServiceRef<string>('test.routes')
    env.provideService(ref, 'here')
    env.onShutdown(() => {
      shutdown.done = env.services.get(ref)
    })
    env.onReload(() => undefined)
    shutdown.clock = env.services.get(clockServiceRef).monotonic() > 0
    env.extensionPoint(adminRoutesExtensionPoint).add({
      method: 'GET',
      path: '/hello/:name',
      scope: 'operator',
      handle: (_req, p) => new Response(`hello ${p.name}`),
    })
  },
})

describe('HTTP listener and the admin API core (/api/v1)', () => {
  let s: Started
  let tokened: Started
  before(async () => {
    s = await start({ plugins: ['routes'] }, { queue, plugins: [routes] })
    tokened = await start({ http: { main: { port: 0 }, admin: { token: 'sekrit' } } })
  })
  after(async () => {
    await s.stop()
    await tokened.stop()
    assert.deepEqual(shutdown, { clock: true, done: 'here' })
  })
  /** As an operator tool: with the server's admin token. */
  const get = (path: string, init?: RequestInit, port = s.http) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${s.server.adminToken}`, ...(init?.headers as Record<string, string>) },
    })

  it('probes, metrics and 404/405', async () => {
    assert.deepEqual(await (await get('/api/v1/livez')).json(), { live: true })
    const ready = await get('/api/v1/readyz')
    assert.equal(ready.status, 200)
    assert.equal(((await ready.json()) as { ready: boolean }).ready, true)
    assert.equal((await get('/nope')).status, 404)
    assert.equal((await get('/api/v1/nope')).status, 404)
    assert.equal((await get('/api/v1/livez', { method: 'POST' })).status, 405)
    assert.equal(await (await get('/api/v1/hello/world')).text(), 'hello world')
    assert.equal((await get('/api/v1/hello/%ZZ')).status, 404)
  })

  it('operator routes need the admin token from every address, loopback included', async () => {
    const status = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: s.http, path: '/api/v1/queue/stats', headers }, (res) => {
          res.resume()
          resolve(res.statusCode as number)
        })
        req.once('error', reject)
        req.end()
      })
    // a same-host reverse proxy, a DNS-rebound page and a local process all connect from loopback
    for (const headers of [
      {},
      { host: 'localhost' },
      { 'x-forwarded-for': '203.0.113.9' },
      { host: 'rebound.example' },
    ] as Record<string, string>[])
      assert.equal(await status(headers), 401, JSON.stringify(headers))
    assert.equal(await status({ authorization: 'Bearer wrong' }), 401)
    assert.equal(await status({ authorization: `Bearer ${s.server.adminToken}` }), 200)
    assert.match(s.server.adminToken, /^[\w-]{43}$/, 'library mode makes a token per process')
  })

  it('the HTTPS listener honours tls.ini min_version, as the TCP listeners do', async () => {
    const t = await start({
      http: { main: { port: 0, tls: true } },
      tls: { main: { key: tlsKey.toString(), cert: tlsCert.toString(), min_version: 'TLSv1.3' } },
    })
    try {
      const version = (maxVersion: tls.SecureVersion) =>
        new Promise<string>((resolve) => {
          const sock = tls.connect({ host: '127.0.0.1', port: t.http, rejectUnauthorized: false, maxVersion }, () => {
            resolve(sock.getProtocol() as string)
            sock.destroy()
          })
          sock.once('error', () => resolve('refused'))
        })
      assert.equal(await version('TLSv1.2'), 'refused')
      assert.equal(await version('TLSv1.3'), 'TLSv1.3')
    } finally {
      await t.stop()
    }
  })

  it('every response is unsniffable and unframeable unless the mount says otherwise', async () => {
    for (const path of ['/api/v1/livez', '/nope', '/api/v1/hello/world']) {
      const res = await get(path)
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path)
      assert.equal(res.headers.get('x-frame-options'), 'DENY', path)
    }
  })

  it('queues, lists, explains and removes a message', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<a@b.test> RET=HDRS ENVID=e1')
    await c.send('RCPT TO:<x@example.com> NOTIFY=FAILURE')
    await c.send('DATA')
    c.write('Subject: q\r\n\r\nb\r\n.\r\n')
    const reply = await c.read()
    const txn = /Message Queued \(([^)]+)\)/.exec(reply)?.[1] as string
    assert.ok(txn, reply)
    c.close()
    const [entry] = queue.items.values()
    const item = entry?.item
    assert.equal(item?.destination.class, 'local')
    assert.deepEqual(item?.dsn, { ret: 'HDRS', envid: 'e1' })
    assert.match(entry?.body.toString() ?? '', /^Received: /)
    const list = (await (await get('/api/v1/queue?class=local&state=ready&limit=5')).json()) as {
      items: { id: string }[]
    }
    assert.equal(list.items[0]?.id, item?.id)
    const stats = (await (await get('/api/v1/queue/stats')).json()) as {
      items: number
      byClass: Record<string, number>
    }
    assert.equal(stats.byClass.local, 1)
    assert.equal(((await (await get(`/api/v1/queue/${item?.id}`)).json()) as { id: string }).id, item?.id)
    const explained = (await (await get(`/api/v1/explain/${item?.id}`)).json()) as {
      decisions: { decidedBy: { plugin: string } }[]
    }
    assert.ok(explained.decisions.some((d) => d.decidedBy.plugin === 'core'))
    assert.equal((await get(`/api/v1/explain/${txn}`)).status, 200)
    assert.equal((await get('/api/v1/explain/none')).status, 404)
    assert.deepEqual(await (await get('/api/v1/queue/retry', { method: 'POST' })).json(), { retried: 1 })
    const susp = await get('/api/v1/queue/suspend', { method: 'POST', body: JSON.stringify({ domain: 'example.com' }) })
    assert.deepEqual(await susp.json(), { suspended: true, items: 0 })
    assert.equal((await get('/api/v1/queue/suspend', { method: 'POST', body: '{}' })).status, 400)
    assert.equal((await get(`/api/v1/queue/${item?.id}`, { method: 'DELETE' })).status, 200)
    assert.equal((await get(`/api/v1/queue/${item?.id}`, { method: 'DELETE' })).status, 404)
    assert.equal((await get(`/api/v1/queue/${item?.id}`)).status, 404)
    const metrics = await (await get('/api/v1/metrics')).text()
    assert.match(metrics, /haraka_sessions_total\{protocol="smtp"\} \d+/)
    assert.match(metrics, /haraka_transactions_total\{outcome="queued"\} \d+/)
  })

  it('a probe refuses a signed-in non-operator, and answers anyone else', async () => {
    const webAuth: OperatorAuth = {
      verifyRequest: async (request) => {
        const role = request.headers.get('x-role')
        if (role === null) return { ok: false, response: new Response('', { status: 401 }) }
        return { ok: true, principal: { name: 'p', roles: [role] } }
      },
    }
    const web = await start({}, { services: [{ ref: operatorAuthRef, impl: webAuth }] })
    try {
      const probe = (headers: Record<string, string>) =>
        fetch(`http://127.0.0.1:${web.http}/api/v1/readyz`, { headers: { cookie: 's=1', ...headers } })
      const user = await probe({ 'x-role': 'user' })
      assert.deepEqual([user.status, await user.text()], [403, 'operator role required\n'])
      assert.deepEqual(Object.keys((await (await probe({ 'x-role': 'operator' })).json()) as object), [
        'live',
        'ready',
        'checks',
      ])
      assert.deepEqual(await (await probe({})).json(), { ready: true }, 'a session that ended is a plain probe')
    } finally {
      await web.stop()
    }
  })

  it('operator routes need the token when one is set; probes never do', async () => {
    const p = tokened.http
    assert.equal(tokened.server.adminToken, 'sekrit')
    assert.equal((await get('/api/v1/livez', undefined, p)).status, 200)
    const anonymous = await fetch(`http://127.0.0.1:${p}/api/v1/readyz`)
    assert.deepEqual(await anonymous.json(), { ready: true })
    const operator = await get('/api/v1/readyz', { headers: { authorization: 'Bearer sekrit' } }, p)
    assert.deepEqual(Object.keys((await operator.json()) as object), ['live', 'ready', 'checks'])
    assert.equal((await get('/api/v1/queue', undefined, p)).status, 401)
    const ok = await get('/api/v1/queue', { headers: { authorization: 'Bearer sekrit' } }, p)
    assert.equal(ok.status, 503)
    assert.deepEqual(await ok.json(), { error: 'no queue store' })
  })
})

describe('admin route table', () => {
  it('compiles each route path once, not on every request', async () => {
    let reads = 0
    const counted = definePlugin({
      name: 'counted',
      extends: ['haraka'],
      setup(env) {
        env.extensionPoint(adminRoutesExtensionPoint).add({
          method: 'GET',
          get path() {
            reads++
            return '/counted/:n'
          },
          scope: 'operator',
          handle: (_req, p) => new Response(p.n),
        })
      },
    })
    const server = await createServer({
      config: { http: { main: { enabled: false } }, log: { main: { level: 'emerg' } }, plugins: ['counted'] },
      plugins: [counted],
    })
    try {
      const dispatch = server.services.get(httpDispatchRef)
      for (const n of ['1', '2', '3']) {
        const res = await dispatch(
          new Request(`http://localhost/api/v1/counted/${n}`, {
            headers: { authorization: `Bearer ${server.adminToken}` },
          }),
        )
        assert.equal(await res.text(), n)
      }
      assert.equal(reads, 1)
    } finally {
      await server.close()
    }
  })

  describe('route paths', () => {
    let server: Awaited<ReturnType<typeof createServer>>
    const literal = [
      '/x/a.b',
      '/x/a+b',
      '/x/(a)',
      '/x/[ab]',
      '/x/a*',
      '/x/a|b',
      '/x/y$',
      '/x/a?',
      '/x/a{2}',
      '/x/:id/c.d',
    ]
    before(async () => {
      const plugin = definePlugin({
        name: 'literal_paths',
        extends: ['haraka'],
        setup(env) {
          for (const path of literal) {
            env.extensionPoint(adminRoutesExtensionPoint).add({
              method: 'GET',
              path,
              scope: 'operator',
              handle: (_req, p) => new Response(`${path} ${JSON.stringify(p)}`),
            })
          }
        },
      })
      server = await createServer({
        config: { http: { main: { enabled: false } }, log: { main: { level: 'emerg' } }, plugins: ['literal_paths'] },
        plugins: [plugin],
      })
    })
    after(() => server.close())

    const answer = async (path: string) => {
      const res = await server.services.get(httpDispatchRef)(
        new Request(`http://localhost/api/v1${path}`, { headers: { authorization: `Bearer ${server.adminToken}` } }),
      )
      return res.status === 200 ? await res.text() : res.status
    }

    it('match every character literally', async () => {
      for (const path of ['/x/a.b', '/x/a+b', '/x/(a)', '/x/[ab]', '/x/a*', '/x/a|b', '/x/y$']) {
        assert.equal(await answer(path), `${path} {}`)
      }
    })

    it('do not widen a match', async () => {
      for (const path of ['/x/aXb', '/x/aab', '/x/a', '/x/b', '/x/ab', '/x/aa', '/x/y', '/x/', '/x/a2']) {
        assert.equal(await answer(path), 404, path)
      }
    })

    it('escape the text around a :name parameter', async () => {
      assert.equal(await answer('/x/7/c.d'), '/x/:id/c.d {"id":"7"}')
      assert.equal(await answer('/x/7/cXd'), 404)
    })

    it('ignore a trailing slash and decode the parameter', async () => {
      assert.equal(await answer('/x/a.b/'), '/x/a.b {}')
      assert.equal(await answer('/x/a%20b/c.d'), '/x/:id/c.d {"id":"a b"}')
      assert.equal(await answer('/X/a.b'), 404)
    })
  })
})
