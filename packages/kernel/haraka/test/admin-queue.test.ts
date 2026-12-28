import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { type QueueItem, QueuePartitionsError, type QueueStore } from '#queue'
import { waitFor } from '@haraka/testing'
import { createServer, dnsServiceRef, type Server } from 'haraka'
import { zoneResolver } from '../../../../conformance/outbound/fake-dns.ts'
import { type MemoryQueue, memoryQueue } from '../../../../conformance/outbound/memory-queue.ts'
import { request } from '../../../../conformance/server/queue/kit.ts'
import { queueBulkRoutes, SITE_LOOKUPS, siteGroups } from '../src/admin-queue.ts'
import { recordSink } from './support.ts'

const google = { MX: [{ exchange: 'aspmx.l.google.com', priority: 1 }] }

describe('admin API: the queue by site, domain, tenant, campaign and pool (/api/v1/queue)', () => {
  let dir = ''
  let server: Server
  let queue: MemoryQueue
  const log = recordSink()
  const items: QueueItem[] = []
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-admin-queue-'))
    const files = {
      services: 'outbound\n',
      'http.ini': '[main]\nhost=127.0.0.1\nport=0\n',
      'outbound.ini': '[main]\npoll=50ms\n[shaping]\nenabled=true\n',
      'shaping.yaml': 'version: 1\nsources:\n  a: {}\n  b: {}\npools:\n  bulk: [a]\n  warm: [b]\n',
    }
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
    queue = memoryQueue()
    server = await createServer({
      config: { dir },
      log: { sinks: [log], level: 'debug' },
      queue,
      services: [
        {
          ref: dnsServiceRef,
          impl: zoneResolver({
            'g1.example': google,
            'g2.example': google,
            'o.example': { MX: [{ exchange: 'mx.o.example', priority: 1 }] },
            'h.example': google,
            'gone.example': {},
            // a temporary failure: the items stay queued, deferred
            'aspmx.l.google.com': { fail: { code: 'DNS_SERVFAIL' } },
            'mx.o.example': { fail: { code: 'DNS_SERVFAIL' } },
          }),
        },
      ],
    })
    await server.listen()
    const put = async (spec: Parameters<typeof request>[0]) => items.push(...(await queue.enqueue(request(spec))))
    await put({ rcpts: ['a@g1.example', 'b@g2.example'], tenant: 't1', campaign: 'promo', pool: 'bulk' })
    await put({ rcpts: ['c@g1.example'], tenant: 't1', campaign: 'promo', pool: 'bulk' })
    await put({ rcpts: ['d@o.example'], tenant: 't2', campaign: 'news' })
    await put({ rcpts: ['e@g1.example'] })
    // outbound looks up each domain's site, cannot resolve the MX hosts and defers every item
    await waitFor(
      async () => ((await queue.list({ state: 'deferred' }, { limit: 10 })).items.length === 5 ? true : undefined),
      'deferred',
    )
  })
  after(async () => {
    await server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const call = async (p: string, init: { method?: string; json?: unknown; body?: string } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.http?.port}/api/v1${p}`, {
      method: init.method ?? (init.json !== undefined || init.body !== undefined ? 'POST' : 'GET'),
      headers: { authorization: `Bearer ${server.adminToken}`, 'content-type': 'application/json' },
      ...(init.json !== undefined && { body: JSON.stringify(init.json) }),
      ...(init.body !== undefined && { body: init.body }),
    })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  type Group = {
    key: string | null
    ready: number
    deferred: number
    leased: number
    quarantined: number
    domains?: number
  }
  const groups = (b: Record<string, unknown>) => (b.groups as Group[]).map((g) => [g.key, g.deferred])

  it('summarises by campaign, tenant and pool from the store, a page at a time', async () => {
    assert.deepEqual(groups((await call('/queue/summary?by=campaign')).body), [
      [null, 1],
      ['news', 1],
      ['promo', 3],
    ])
    const first = (await call('/queue/summary?by=tenant&limit=1')).body
    assert.deepEqual(groups(first), [[null, 1]])
    const next = (await call(`/queue/summary?by=tenant&limit=1&cursor=${first.cursor}`)).body
    assert.deepEqual(groups(next), [['t1', 3]])
    assert.deepEqual(groups((await call('/queue/summary?by=pool&tenant=t1')).body), [['bulk', 3]])
    assert.deepEqual(groups((await call('/queue/summary?domain=G1.example')).body), [['g1.example', 3]])
    assert.equal((await call('/queue/summary?by=colour')).status, 400)
    assert.equal((await call('/queue/summary?cursor=garbage')).status, 400)
    assert.equal((await call(`/queue/summary?campaign=${'x'.repeat(256)}`)).status, 400)
  })

  it('shows failure categories per group, and retries by category', async () => {
    const cats = (await call('/queue/summary?by=campaign&categories=1')).body.groups as {
      key: string | null
      categories: Record<string, number>
    }[]
    assert.deepEqual(
      cats.map((g) => [g.key, g.categories]),
      [
        [null, { dns: 1 }],
        ['news', { dns: 1 }],
        ['promo', { dns: 3 }],
      ],
      'deferred recipients per category: the MX hosts did not resolve',
    )
    const sites = (await call('/queue/summary?by=site&categories=1')).body.groups as { categories: object }[]
    assert.deepEqual(sites[0]?.categories, { dns: 4 }, 'google: g1 and g2')
    assert.equal((await call('/queue/summary?category=dns')).status, 400)
    assert.equal((await call('/queue/retry?category=nonsense', { method: 'POST' })).status, 400)
    assert.deepEqual((await call('/queue/retry?category=spam', { method: 'POST' })).body, { retried: 0 })
    assert.deepEqual((await call('/queue/retry?category=dns&tenant=t2', { method: 'POST' })).body, { retried: 1 })
    assert.equal((await call('/queue/suspend', { json: { pool: 'bulk', category: 'dns' } })).status, 400)
    await waitFor(
      async () => ((await queue.list({ state: 'deferred' }, { limit: 10 })).items.length === 5 ? true : undefined),
      'deferred again',
    )
  })

  it('summarises by MX site: domains sharing Google MX hosts are one site', async () => {
    const { body } = await call('/queue/summary?by=site')
    assert.equal(body.truncated, false)
    assert.deepEqual(
      (body.groups as Group[]).map((g) => [g.key, g.deferred, g.domains]),
      [
        ['google', 4, 2],
        ['mx:mx.o.example', 1, 1],
      ],
    )
  })

  it('retries now by site and campaign, each audited and counted', async () => {
    assert.deepEqual((await call('/queue/retry?site=google&campaign=promo', { method: 'POST' })).body, { retried: 3 })
    assert.ok(
      log.records.some(
        (r) => r.scope === 'admin' && r.msg === 'admin token queue.retry {"campaign":"promo","site":"google"} -> 3',
      ),
    )
    await waitFor(
      async () => ((await queue.list({ state: 'deferred' }, { limit: 10 })).items.length === 5 ? true : undefined),
      'deferred again',
    )
  })

  it('suspends and resumes a campaign, a pool, a domain, or a site (a shaping override)', async () => {
    assert.deepEqual((await call('/queue/suspend', { json: { tenant: 't1', campaign: 'promo' } })).body, {
      suspended: true,
      items: 3,
    })
    assert.deepEqual((await call('/queue/resume', { json: { tenant: 't1', campaign: 'promo' } })).body, {
      resumed: true,
      items: 3,
    })
    assert.equal((await call('/queue/suspend', { json: { campaign: 'promo' } })).body.items, 3, "every tenant's promo")
    assert.equal((await call('/queue/suspend', { json: { tenant: 't2', campaign: 'promo' } })).body.items, 0)
    assert.equal((await call('/queue/resume', { json: { campaign: 'promo' } })).body.items, 3)
    assert.equal((await call('/queue/suspend', { json: { pool: 'bulk', until: Date.now() + 60_000 } })).body.items, 3)
    assert.equal((await call('/queue/resume', { json: { pool: 'bulk' } })).body.items, 3)
    assert.equal((await call('/queue/suspend', { json: { domain: 'o.example' } })).body.items, 1)
    assert.equal((await call('/queue/resume', { json: { domain: 'o.example' } })).body.items, 1)
    assert.deepEqual((await call('/queue/suspend', { json: { site: 'google', until: Date.now() + 3_600_000 } })).body, {
      suspended: true,
      items: 4,
    })
    const live = (await call('/outbound/shaping/overrides')).body.overrides as { id: string }[]
    assert.deepEqual(
      live.map((o) => o.id),
      ['admin:suspend_site|*|google'],
    )
    await call('/queue/resume', { json: { site: 'google' } })
    assert.deepEqual((await call('/outbound/shaping/overrides')).body.overrides, [])
    for (const json of [
      { tenant: 't1' },
      { domain: 'o.example', pool: 'bulk' },
      {},
      { pool: 'bulk', until: 'tomorrow' },
      { site: 'google', until: Date.now() + 40 * 86_400_000 },
    ])
      assert.equal((await call('/queue/suspend', { json })).status, 400, JSON.stringify(json))
    assert.equal((await call('/queue/suspend', { body: '{' })).status, 400)
    assert.equal((await call('/queue/suspend', { json: [1] })).status, 400)
  })

  it('rebinds to another pool and bounces, refusing an empty filter, an unknown pool and a bad reason', async () => {
    assert.equal((await call('/queue/rebind', { json: { to: 'warm' } })).status, 400, 'never the whole queue')
    assert.equal((await call('/queue/rebind', { json: { campaign: 'promo', to: 'nope' } })).status, 400)
    assert.equal((await call('/queue/rebind', { json: { campaign: 'promo' } })).status, 400)
    assert.deepEqual((await call('/queue/rebind', { json: { campaign: 'promo', to: 'warm' } })).body, { rebound: 3 })
    assert.deepEqual(groups((await call('/queue/summary?by=pool')).body), [
      [null, 2],
      ['warm', 3],
    ])
    assert.deepEqual((await call('/queue/rebind', { json: { pool: 'warm', to: null } })).body, { rebound: 3 })
    for (const reason of ['', 'cancelled\r\nX-Injected: 1', 5, undefined])
      assert.equal((await call('/queue/bounce', { json: { campaign: 'news', reason } })).status, 400, String(reason))
    assert.equal((await call('/queue/bounce', { json: { reason: 'x' } })).status, 400)
    assert.deepEqual((await call('/queue/bounce', { json: { category: 'spam', reason: 'x' } })).body, { bounced: 0 })
    assert.deepEqual((await call('/queue/bounce', { json: { site: 'mx:mx.o.example', reason: 'cancelled' } })).body, {
      bounced: 1,
    })
    await waitFor(async () => ((await queue.get((items[3] as QueueItem).id)) === null ? true : undefined), 'bounced')
    const metrics = await (await fetch(`http://127.0.0.1:${server.http?.port}/api/v1/metrics`)).text()
    assert.match(metrics, /admin_action_items_total\{action="queue.bounce"\} 1/)
    assert.match(metrics, /admin_actions_total\{action="queue.rebind"\} 2/)
  })

  it('by site, resolves the domains this worker has not looked up yet, and acts on the same set it shows', async () => {
    // held: outbound never attempts them, so no lookup has put their domains in this worker's site cache
    const held = (rcpt: string) =>
      queue.enqueue({ ...request({ rcpts: [rcpt], campaign: 'held' }), holdUntil: Date.now() + 3_600_000 })
    await held('x@h.example')
    await held('y@gone.example')
    const { body } = await call('/queue/summary?by=site&campaign=held')
    assert.deepEqual(
      (body.groups as Group[]).map((g) => [g.key, g.ready + g.deferred, g.domains]).sort(),
      [
        ['domain:gone.example', 1, 1],
        ['google', 1, 1],
      ],
      'nothing under null: a domain without MX hosts is a site of its own',
    )
    assert.deepEqual((await call('/queue/rebind', { json: { site: 'google', campaign: 'held', to: 'warm' } })).body, {
      rebound: 1,
    })
    assert.deepEqual(groups((await call('/queue/summary?by=pool&campaign=held')).body), [
      [null, 1],
      ['warm', 1],
    ])
  })

  it('releases one quarantined item, and no other', async () => {
    const hold = async (rcpt: string) => {
      const [item] = await queue.enqueue({
        ...request({ rcpts: [rcpt], campaign: 'quar' }),
        holdUntil: Date.now() + 3_600_000,
      })
      await queue.quarantine((item as QueueItem).id, 'virus found')
      return (item as QueueItem).id
    }
    const [first, second] = [await hold('q1@h.example'), await hold('q2@h.example')]
    const quarantined = async () => (await queue.list({ state: 'quarantined' }, { limit: 10 })).items.map((i) => i.id)
    assert.deepEqual((await quarantined()).sort(), [first, second].sort())

    assert.deepEqual(await call(`/queue/${first}/release`, { method: 'POST' }), { status: 200, body: { released: 1 } })
    assert.deepEqual(await quarantined(), [second])
    assert.equal((await queue.get(first as never))?.quarantined, undefined)
    assert.deepEqual(await call('/queue/retry?state=quarantined&campaign=quar', { method: 'POST' }), {
      status: 200,
      body: { retried: 1 },
    })
    assert.deepEqual(await quarantined(), [])

    assert.equal((await call(`/queue/${first}/release`, { method: 'POST' })).status, 409, 'no longer quarantined')
    assert.equal((await call('/queue/q-none/release', { method: 'POST' })).status, 404)
    assert.match(
      await (await fetch(`http://127.0.0.1:${server.http?.port}/api/v1/metrics`)).text(),
      /admin_actions_total\{action="queue.release"\} 1/,
    )
  })
})

describe('siteGroups', () => {
  it('looks sites up a bounded number at a time, and reads at most SITE_SCAN domains', async () => {
    const q = memoryQueue()
    for (let i = 0; i < 40; i++) await q.enqueue(request({ rcpts: [`a@d${i}.example`] }))
    let now = 0
    let most = 0
    const egress = {
      async siteOf(d: { domain: string }) {
        most = Math.max(most, ++now)
        await new Promise((r) => setTimeout(r, 2))
        now--
        return d.domain.startsWith('d1') ? 'one' : 'other'
      },
    } as unknown as Parameters<typeof siteGroups>[1]
    const { groups, truncated } = await siteGroups(q, egress, {})
    assert.equal(most, SITE_LOOKUPS)
    assert.equal(truncated, false)
    assert.deepEqual(groups.map((g) => [g.key, g.domains.length]).sort(), [
      ['one', 11],
      ['other', 29],
    ])
    await q.close()
  })
})

describe('admin API: a change some queue partitions could not make', () => {
  const partial = (op: 'retryNow' | 'rebind' | 'bounceMatching') =>
    new QueuePartitionsError(
      op,
      [
        { partition: 1, count: 2 },
        { partition: 0, error: 'queue partition 0: owner not responding' },
      ],
      true,
    )
  const audits: [string, string, number | undefined][] = []
  const queue = {
    retryNow: async () => {
      throw partial('retryNow')
    },
    rebind: async () => {
      throw partial('rebind')
    },
    bounceMatching: async () => {
      throw partial('bounceMatching')
    },
  } as unknown as QueueStore
  const routes = queueBulkRoutes({
    queue: () => queue,
    egress: () =>
      ({ view: () => ({ pools: { warm: {} } }) }) as unknown as ReturnType<
        Parameters<typeof queueBulkRoutes>[0]['egress']
      >,
    audit: (_req, action, detail, items) => void audits.push([action, detail, items]),
  })
  const post = async (p: string, body?: unknown) => {
    const route = routes.find((r) => r.method === 'POST' && r.path === p.split('?')[0])
    const res = await (route as (typeof routes)[number]).handle(
      new Request(`http://x/api/v1${p}`, { method: 'POST', ...(body !== undefined && { body: JSON.stringify(body) }) }),
      {},
    )
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  it('answers 207 with what each partition did, and audits the part applied', async () => {
    const partitions = [
      { partition: 1, count: 2 },
      { partition: 0, error: 'queue partition 0: owner not responding' },
    ]
    assert.deepEqual(await post('/queue/retry?domain=x.example'), {
      status: 207,
      body: { retried: 2, partitions },
    })
    assert.deepEqual(await post('/queue/rebind', { domain: 'x.example', to: 'warm' }), {
      status: 207,
      body: { rebound: 2, partitions },
    })
    assert.deepEqual(await post('/queue/bounce', { domain: 'x.example', reason: 'gone' }), {
      status: 207,
      body: { bounced: 2, partitions },
    })
    assert.deepEqual(audits, [
      ['queue.retry', '{"domain":"x.example","failed":[0]}', 2],
      ['queue.rebind', '{"domain":"x.example","to":"warm","failed":[0]}', 2],
      ['queue.bounce', '{"domain":"x.example","reason":"gone","failed":[0]}', 2],
    ])
  })
})

describe('admin API: a site change some queue partitions could not make for some domains', () => {
  const parts = {
    'a.example': null,
    'b.example': [
      { partition: 1, count: 2 },
      { partition: 0, error: 'e0' },
    ],
    'c.example': [
      { partition: 1, count: 1 },
      { partition: 0, count: 4 },
      { partition: 2, error: 'e2' },
    ],
    'd.example': [
      { partition: 1, error: 'e1' },
      { partition: 2, count: 5 },
      { partition: 0, error: 'e0 again' },
    ],
  } as const
  const audits: [string, string, number | undefined][] = []
  let broken = false
  const queue = {
    summary: async () => ({
      groups: Object.keys(parts).map((key) => ({ key, ready: 1, deferred: 0, leased: 0, quarantined: 0, oldest: 0 })),
      cursor: null,
    }),
    retryNow: async (f: { domain: keyof typeof parts }) => {
      if (broken) throw new Error('disk on fire')
      const p = parts[f.domain]
      if (p === null) return 3
      throw new QueuePartitionsError('retryNow', p, true)
    },
  } as unknown as QueueStore
  const routes = queueBulkRoutes({
    queue: () => queue,
    egress: () =>
      ({ view: () => ({ pools: {} }), siteOf: async () => 'mx' }) as unknown as ReturnType<
        Parameters<typeof queueBulkRoutes>[0]['egress']
      >,
    audit: (_req, action, detail, items) => void audits.push([action, detail, items]),
  })
  const retry = (query: string) =>
    (routes.find((r) => r.path === '/queue/retry') as (typeof routes)[number]).handle(
      new Request(`http://x/api/v1/queue/retry?${query}`, { method: 'POST' }),
      {},
    )

  it('counts every domain, and reports a partition failed if it failed for any domain', async () => {
    const res = await retry('site=mx')
    assert.equal(res.status, 207)
    assert.deepEqual(await res.json(), {
      retried: 15,
      partitions: [
        { partition: 1, error: 'e1' },
        { partition: 0, error: 'e0' },
        { partition: 2, error: 'e2' },
      ],
    })
    assert.deepEqual(audits, [['queue.retry', '{"site":"mx","failed":[1,0,2]}', 15]])
    // a site the queue does not reach takes no domain
    const none = await retry('site=elsewhere')
    assert.deepEqual([none.status, await none.json()], [200, { retried: 0 }])
  })

  it("any other failure is the caller's, for a site or one filter", async () => {
    broken = true
    await assert.rejects(Promise.resolve(retry('site=mx')), /disk on fire/)
    await assert.rejects(Promise.resolve(retry('domain=a.example')), /disk on fire/)
  })
})
