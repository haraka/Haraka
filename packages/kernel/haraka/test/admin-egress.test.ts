import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer, operatorAuthRef, type OperatorAuth, type Server } from 'haraka'
import { recordSink } from './support.ts'

interface Started {
  server: Server
  http: number
  log: ReturnType<typeof recordSink>
}

/** A web sign-in: `x-who` names the principal, `x-role` its role. */
const webAuth: OperatorAuth = {
  verifyRequest: async (request) => {
    const name = request.headers.get('x-who')
    if (name === null) return { ok: false, response: new Response('', { status: 401 }) }
    return { ok: true, principal: { name, roles: [request.headers.get('x-role') ?? 'user'] } }
  },
}

const dirs: string[] = []
async function boot(files: Record<string, string>): Promise<Started> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-admin-egress-'))
  dirs.push(dir)
  const all = { services: 'outbound\n', 'http.ini': '[main]\nhost=127.0.0.1\nport=0\n', ...files }
  for (const [name, text] of Object.entries(all)) fs.writeFileSync(path.join(dir, name), text)
  const log = recordSink()
  const server = await createServer({
    config: { dir },
    log: { sinks: [log], level: 'debug' },
    services: [{ ref: operatorAuthRef, impl: webAuth }],
  })
  await server.listen()
  return { server, http: server.http?.port ?? 0, log }
}

describe('admin API: egress pools and live shaping (/api/v1/outbound)', () => {
  let s: Started
  let off: Started
  before(async () => {
    s = await boot({
      'outbound.ini': '[shaping]\nenabled=true\n',
      'shaping.yaml': 'version: 1\nsources:\n  a: {address: 192.0.2.1}\n  b: {}\npools:\n  bulk: [a, b]\n',
    })
    off = await boot({})
  })
  after(async () => {
    await s.server.close()
    await off.server.close()
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
  })
  const call = (path: string, init: RequestInit & { json?: unknown } = {}, on = s) =>
    fetch(`http://127.0.0.1:${on.http}/api/v1${path}`, {
      ...init,
      ...(init.json !== undefined && { body: JSON.stringify(init.json) }),
      headers: { authorization: `Bearer ${on.server.adminToken}`, 'content-type': 'application/json' },
      ...(init.json !== undefined && { method: init.method ?? 'POST' }),
    })

  it('shows sources, pools and overrides', async () => {
    const view = (await (await call('/outbound/shaping')).json()) as {
      enabled: boolean
      workers: number
      sources: { name: string; quarantined: unknown }[]
      pools: Record<string, unknown>
    }
    assert.equal(view.enabled, true)
    assert.deepEqual(
      view.sources.map((x) => [x.name, x.quarantined]),
      [
        ['a', null],
        ['b', null],
      ],
    )
    assert.deepEqual(Object.keys(view.pools).toSorted(), ['bulk', 'default'])
    assert.deepEqual(await (await call('/outbound/shaping/overrides')).json(), { overrides: [] })
  })

  it('adds and clears an override, auditing each change', async () => {
    const add = await call('/outbound/shaping/overrides', {
      method: 'POST',
      json: { action: 'throttle', source: 'a', site: 'google', duration: '15m', max_message_rate: '10/m' },
    })
    assert.equal(add.status, 201)
    const o = (await add.json()) as { id: string; rule: string; expiresAt: number; createdAt: number }
    assert.deepEqual([o.id, o.rule, o.expiresAt - o.createdAt], ['admin:throttle|a|google', 'admin', 900_000])
    const list = (await (await call('/outbound/shaping/overrides')).json()) as {
      overrides: { id: string; set: { maxMessageRate: string } }[]
    }
    assert.deepEqual(
      list.overrides.map((x) => [x.id, x.set.maxMessageRate]),
      [[o.id, '10/min']],
    )
    assert.equal(
      (await call(`/outbound/shaping/overrides/${encodeURIComponent(o.id)}`, { method: 'DELETE' })).status,
      200,
    )
    assert.equal(
      (await call(`/outbound/shaping/overrides/${encodeURIComponent(o.id)}`, { method: 'DELETE' })).status,
      404,
    )
    const audit = s.log.records.filter((r) => r.msg.startsWith('admin token shaping.'))
    assert.deepEqual(
      audit.map((r) => [r.msg.replace(/until \S+/, 'until T'), r.scope]),
      [
        ['admin token shaping.override admin:throttle|a|google until T -> 1', 'admin'],
        ['admin token shaping.clear admin:throttle|a|google -> 1', 'admin'],
        ['admin token shaping.clear admin:throttle|a|google -> 0', 'admin'],
      ],
    )
    const metrics = await (await call('/metrics')).text()
    assert.match(metrics, /admin_actions_total\{action="shaping.clear"\} 2/)
    assert.match(metrics, /admin_action_items_total\{action="shaping.override"\} 1/)
  })

  it('quarantines and restores a source', async () => {
    const q = await call('/outbound/sources/a/quarantine', {
      method: 'POST',
      json: { reason: 'SBL listing', duration: '1d' },
    })
    assert.equal(q.status, 201)
    const view = (await (await call('/outbound/shaping')).json()) as {
      sources: { name: string; blocked: string | null; quarantined: { reason: string } | null }[]
    }
    assert.deepEqual(
      view.sources.map((x) => [x.name, x.blocked, x.quarantined?.reason ?? null]),
      [
        ['a', 'suspended', 'SBL listing'],
        ['b', null, null],
      ],
    )
    assert.deepEqual(await (await call('/outbound/sources/a/quarantine', { method: 'DELETE' })).json(), { restored: 1 })
    assert.deepEqual(await (await call('/outbound/sources/a/quarantine', { method: 'DELETE' })).json(), { restored: 0 })
  })

  it("audits an operator's web sign-in by name; any other role is refused", async () => {
    const as = (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${s.http}/api/v1/outbound/sources/b/quarantine`, { method: 'DELETE', headers })
    assert.equal((await as({ 'x-who': 'ops@example.com', 'x-role': 'operator' })).status, 200)
    assert.ok(s.log.records.some((r) => r.msg === 'admin ops@example.com source.restore b -> 0'))
    assert.equal((await as({ 'x-who': 'tenant@example.com', 'x-role': 'tenant-admin' })).status, 403)
  })

  it('refuses bad input with 400, never a crash', async () => {
    for (const [path, init] of [
      ['/outbound/shaping/overrides', { method: 'POST', body: '{' }],
      [
        '/outbound/shaping/overrides',
        { method: 'POST', json: { action: 'suspend', source: 'a', site: 'g', duration: '400d' } },
      ],
      [
        '/outbound/shaping/overrides',
        { method: 'POST', json: { action: 'suspend', source: 'zz', site: 'g', duration: '1h' } },
      ],
      ['/outbound/sources/zz/quarantine', { method: 'POST', json: {} }],
      ['/outbound/sources/a/quarantine', { method: 'POST', json: { reason: 'x\r\nInjected: 1' } }],
      ['/outbound/sources/zz/quarantine', { method: 'DELETE' }],
    ] as const) {
      const r = await call(path, init as RequestInit)
      assert.equal(r.status, 400, `${init.method} ${path}`)
    }
  })

  it('answers 409 while shaping is off, and needs operator credentials', async () => {
    assert.deepEqual(await (await call('/outbound/shaping', {}, off)).json(), { enabled: false })
    for (const [path, method] of [
      ['/outbound/shaping/overrides', 'GET'],
      ['/outbound/shaping/overrides', 'POST'],
      ['/outbound/shaping/overrides/x', 'DELETE'],
      ['/outbound/sources/a/quarantine', 'POST'],
      ['/outbound/sources/a/quarantine', 'DELETE'],
    ]) {
      const init = method === 'GET' ? { method } : { method: method as string, json: {} }
      assert.equal((await call(path as string, init, off)).status, 409, `${method} ${path}`)
      const anon = await fetch(`http://127.0.0.1:${s.http}/api/v1${path}`, { method })
      assert.equal(anon.status, 401, `anonymous ${method} ${path}`)
    }
  })
})
