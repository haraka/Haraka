import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Counter, Gauge, Metrics } from '#core'
import type { QueueItem } from '#queue'
import { createTestKernel } from '@haraka/testing'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  compileShaping,
  envelopeAddress,
  MemoryShapingCoordinator,
  type Reservation,
  type ShapingBackend,
  type ShapingOverride,
  type Site,
  TrafficShaper,
} from '../../src/outbound/index.ts'

const log = createTestKernel({ hooks: {}, plugins: [] }).log
let n = 0
const item = (o: { tenant?: string } = {}) =>
  ({
    id: `q${n++}`,
    tenant: o.tenant ?? null,
    mailFrom: envelopeAddress('a@src.test'),
    destination: { class: 'remote', domain: 'x.test', transport: 'smtp', relay: null },
    notes: {},
    origin: { session: null, txn: null, remoteIp: null, auth: null },
  }) as unknown as QueueItem

const site: Site = { id: 'mx:mx.test', policy: null }

/** A backend whose override list the test sets. */
function manual(): ShapingBackend & { publish(o: readonly ShapingOverride[]): void; reports: unknown[] } {
  let live: readonly ShapingOverride[] = []
  const subs = new Set<(o: readonly ShapingOverride[]) => void>()
  const reports: unknown[] = []
  return {
    reports,
    report: (e) => reports.push(e),
    overrides: () => live,
    warmup: async (r) => ({ granted: r.n, waitMs: 0, sent: { hour: r.n, day: r.n } }),
    subscribe(fn) {
      subs.add(fn)
      return () => subs.delete(fn)
    },
    publish(o) {
      live = o
      for (const fn of subs) fn(o)
    },
    async set(o) {
      this.publish([...live.filter((x) => x.id !== o.id), o])
    },
    async clear(id) {
      const had = live.some((x) => x.id === id)
      this.publish(live.filter((x) => x.id !== id))
      return had
    },
    close() {},
  }
}

const override = (o: Partial<ShapingOverride>): ShapingOverride => ({
  id: 'x',
  rule: 'r',
  action: 'suspend',
  source: 'a',
  site: site.id,
  set: {},
  reason: '',
  createdAt: 0,
  expiresAt: 1_000_000,
  triggers: 1,
  ...o,
})

function recorder() {
  const values: Record<string, number> = {}
  const key = (name: string, labels?: Readonly<Record<string, string>>) =>
    `${name}${labels ? JSON.stringify(labels) : ''}`
  const counter = (name: string): Counter => ({
    inc: (labels, by = 1) => {
      values[key(name, labels)] = (values[key(name, labels)] ?? 0) + by
    },
  })
  const gauge = (name: string): Gauge => ({
    set: (v, labels) => {
      values[key(name, labels)] = v
    },
    inc() {},
    dec() {},
  })
  const metrics: Metrics = { counter, gauge, histogram: () => ({ observe() {} }) }
  return { metrics, values }
}

function shaper(
  doc: object,
  o: {
    now?: { t: number }
    backend?: ShapingBackend
    workers?: number
    worker?: number
    sharedQueue?: boolean
    metrics?: Metrics
  } = {},
) {
  const now = o.now ?? { t: 0 }
  return new TrafficShaper({
    dns: zoneResolver({}),
    shaping: compileShaping([{ version: 1, ...doc }]),
    backend: o.backend ?? manual(),
    now: () => now.t,
    log,
    ...(o.workers && { workers: o.workers }),
    ...(o.worker && { worker: o.worker }),
    ...(o.sharedQueue && { sharedQueue: true }),
    ...(o.metrics && { metrics: o.metrics }),
  })
}

const two = { sources: { a: { address: '192.0.2.1', ehlo: 'a.out.test' }, b: { address: '192.0.2.2' } } }
const reserved = (r: ReturnType<TrafficShaper['reserve']>) => {
  assert.ok(!('waitMs' in r), `no room: ${JSON.stringify(r)}`)
  return r as Reservation
}

describe('TrafficShaper', () => {
  it('has room for every source of the site and rotates through the pool', () => {
    const s = shaper({ default: { max_connections: 2 }, ...two })
    assert.deepEqual(s.room(site), { n: 4, waitMs: 0 })
    const items = [item(), item(), item(), item()]
    const picks = items.map((i) => reserved(s.reserve(site, i, 'default')).source.name)
    assert.deepEqual(picks, ['a', 'b', 'a', 'b'])
    assert.deepEqual(s.room(site), { n: 0, waitMs: Number.POSITIVE_INFINITY })
    assert.deepEqual(s.reserve(site, item(), 'default'), { waitMs: 1000, reason: 'connections' })
    s.release(items[0] as QueueItem)
    s.release(items[0] as QueueItem)
    assert.equal(s.room(site).n, 1)
    s.close()
  })

  it('counts leased attempts that have no path yet', () => {
    const s = shaper({ default: { max_connections: 3 } })
    s.hold(site, 2)
    assert.equal(s.room(site).n, 1)
    s.hold(site, -2)
    assert.equal(s.room(site).n, 3)
    s.close()
  })

  it('caps the site over all sources', () => {
    const s = shaper({ default: { max_connections: 5, max_site_connections: 3 }, ...two })
    assert.equal(s.room(site).n, 3)
    for (let i = 0; i < 3; i++) reserved(s.reserve(site, item(), 'default'))
    assert.equal(s.room(site).n, 0)
    assert.deepEqual(s.reserve(site, item(), 'default'), { waitMs: 1000, reason: 'connections' })
    s.close()
  })

  it("with a shared queue, gives a site's connections to as few workers as hold four each, with their part of its rate", () => {
    const doc = { default: { max_connections: 20, max_message_rate: '300/s' } }
    const workers = Array.from({ length: 16 }, (_, i) => shaper(doc, { workers: 16, worker: i + 1, sharedQueue: true }))
    const parts = workers.map((s) => s.limits(site, 'default'))
    // one connection each would put a lease and an attempt in line behind each other, and burst a whole token per
    // worker: 16 at once, over the 15 that 50 ms of 300/s allows
    assert.deepEqual(
      parts.map((l) => l.maxConnections).filter((n) => n),
      [4, 4, 4, 4, 4],
    )
    const rate = parts.reduce(
      (sum, l) => sum + ((l.maxMessageRate?.count ?? 0) * 1000) / (l.maxMessageRate?.perMs ?? 1),
      0,
    )
    assert.equal(rate, 300)
    assert.equal(
      workers.reduce((n, s) => n + s.room(site).n, 0),
      15,
    )
    const ten = Array.from({ length: 16 }, (_, i) =>
      shaper({ default: { max_connections: 10 } }, { workers: 16, worker: i + 1, sharedQueue: true }).limits(
        site,
        'default',
      ),
    )
    assert.deepEqual(
      ten.map((l) => l.maxConnections).filter((n) => n),
      [5, 5],
    )
    for (const s of workers) s.close()
  })

  it('puts an attempt off until the message rate allows it', () => {
    const now = { t: 0 }
    const s = shaper({ default: { max_message_rate: '2/s' } }, { now })
    assert.equal(s.room(site).n, 1)
    reserved(s.reserve(site, item(), 'default'))
    assert.deepEqual(s.room(site), { n: 0, waitMs: 500 })
    assert.deepEqual(s.reserve(site, item(), 'default'), { waitMs: 500, reason: 'rate' })
    now.t = 500
    reserved(s.reserve(site, item(), 'default'))
    s.close()
  })

  it('skips a disabled source and one past its warm-up cap', async () => {
    const now = { t: Date.parse('2026-12-01T10:30:00Z') }
    const backend = new MemoryShapingCoordinator(() => now.t)
    const s = shaper(
      {
        sources: {
          a: { enabled: false },
          b: { warmup: { start: '2026-12-01', schedule: [{ day: 1, per_hour: 1 }] } },
        },
      },
      { now, backend },
    )
    assert.deepEqual(s.reserve(site, item(), 'default'), { waitMs: 1000, reason: 'warmup' }, 'until the grant arrives')
    await new Promise((r) => setImmediate(r))
    const r = reserved(s.reserve(site, item(), 'default'))
    assert.equal(r.source.name, 'b')
    s.release(item())
    assert.deepEqual(s.reserve(site, item(), 'default'), { waitMs: 1000, reason: 'warmup' })
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(s.reserve(site, item(), 'default'), { waitMs: 1_800_000, reason: 'warmup' })
    assert.deepEqual(s.room(site), { n: 0, waitMs: 1_800_000 })
    s.close()
  })

  it("shares a source's warm-up caps among the host's workers", async () => {
    const now = { t: Date.parse('2026-12-01T10:30:00Z') }
    const coordinator = new MemoryShapingCoordinator(() => now.t)
    const doc = { sources: { b: { warmup: { start: '2026-12-01', schedule: [{ day: 1, per_hour: 3, per_day: 4 }] } } } }
    const workers = [1, 2].map(() => shaper(doc, { now, backend: coordinator, workers: 2 }))
    /** Each worker tries `tries` sends, letting grants arrive in between; returns the sends it made. */
    const send = (tries: number) =>
      Promise.all(
        workers.map(async (s) => {
          let sent = 0
          for (let i = 0; i < tries; i++) {
            if (!('waitMs' in s.reserve(site, item(), 'default'))) sent++
            await new Promise((r) => setImmediate(r))
          }
          return sent
        }),
      )
    const total = async (tries: number) => (await send(tries)).reduce((a, b) => a + b, 0)
    assert.equal(await total(5), 3, 'the hour cap, over both workers')
    assert.deepEqual(workers[0]?.reserve(site, item(), 'default'), { waitMs: 1_800_000, reason: 'warmup' })
    now.t += 3_600_000
    assert.equal(await total(5), 1, 'the rest of the day cap')
    for (const s of workers) s.close()
    coordinator.close()
  })

  it('applies suspensions and throttles from the backend', () => {
    const backend = manual()
    const { metrics, values } = recorder()
    const s = shaper({ default: { max_connections: 4 }, ...two }, { backend, metrics })
    backend.publish([override({ action: 'suspend' })])
    assert.equal(s.room(site).n, 4, 'a is suspended at this site; b has 4')
    assert.equal(reserved(s.reserve(site, item(), 'default')).source.name, 'b')
    backend.publish([override({ action: 'suspend_source', site: null, source: 'b' })])
    assert.equal(reserved(s.reserve(site, item(), 'default')).source.name, 'a')
    backend.publish([override({ action: 'suspend_site', source: null })])
    assert.deepEqual(s.reserve(site, item(), 'default'), { waitMs: 1_000_000, reason: 'suspended' })
    assert.deepEqual(s.room({ id: 'other', policy: null }).n, 8)
    backend.publish([
      override({ action: 'throttle', set: { maxConnections: 1 } }),
      override({ action: 'throttle', set: { maxConnections: 2, maxMessageRate: { count: 1, perMs: 1000 } } }),
      override({ action: 'throttle', source: 'b', expiresAt: 0, set: { maxConnections: 1 } }),
    ])
    assert.deepEqual(s.limits(site, 'a'), { maxConnections: 1, maxMessageRate: { count: 1, perMs: 1000 } })
    assert.deepEqual(s.limits(site, 'b'), { maxConnections: 4 }, 'an ended throttle no longer applies')
    assert.equal(values['outbound_shaping_overrides{"action":"throttle"}'], 3)
    assert.equal(values['outbound_shaping_delayed_total{"reason":"suspended"}'], 1)
    assert.equal(values['outbound_egress_attempts_total{"source":"b"}'], 1)
    s.close()
  })

  it("keeps every second's messages within 5 % of the rate over all workers, also after an idle spell", () => {
    const now = { t: 0 }
    const doc = { default: { max_connections: 1000, max_message_rate: '300/s' } }
    const workers = Array.from({ length: 8 }, (_, i) => shaper(doc, { now, workers: 8, worker: i + 1 }))
    const sent: number[] = []
    // busy for 2 s, idle for 3 s (every bucket fills up), then busy again for 3 s
    for (now.t = 0; now.t < 8000; now.t++) {
      if (now.t >= 2000 && now.t < 5000) continue
      for (const s of workers) {
        for (;;) {
          const i = item()
          if ('waitMs' in s.reserve(site, i, 'default')) break
          s.release(i)
          sent.push(now.t)
        }
      }
    }
    let peak = 0
    for (let from = 0; from < 8000; from++) {
      const n = sent.filter((t) => t >= from && t < from + 1000).length
      peak = Math.max(peak, n)
    }
    assert.ok(peak <= 300 * 1.05, `${peak} messages in one second`)
    const busy = sent.filter((t) => t >= 5000).length / 3
    assert.ok(busy >= 300 * 0.98, `${busy} messages per second while busy`)
    for (const s of workers) s.close()
  })

  it("shares each limit among the host's workers: the shares add up to the limit", () => {
    const doc = {
      default: {
        max_connections: 20,
        max_site_connections: 15,
        max_message_rate: '12/s',
        max_connection_rate: '4/s',
        max_deliveries_per_connection: 7,
      },
    }
    const workers = Array.from({ length: 12 }, (_, i) => shaper(doc, { workers: 12, worker: i + 1 }))
    const limits = workers.map((s) => s.limits(site, 'default'))
    const sum = (f: (l: (typeof limits)[number]) => number | undefined) => limits.reduce((a, l) => a + (f(l) ?? 0), 0)
    assert.equal(
      sum((l) => l.maxConnections),
      20,
    )
    assert.equal(
      sum((l) => l.maxSiteConnections),
      15,
    )
    assert.deepEqual(new Set(limits.map((l) => l.maxConnections)), new Set([1, 2]))
    assert.ok(
      limits.every((l) => (l.maxSiteConnections === 2 ? l.maxConnections === 2 : true)),
      "a worker's parts of the path and the site line up",
    )
    assert.ok(Math.abs(sum((l) => l.maxMessageRate?.count) - 12) < 1e-9)
    assert.ok(Math.abs(sum((l) => l.maxConnectionRate?.count) - 4) < 1e-9)
    for (const l of limits) {
      const rate = (l.maxMessageRate?.count ?? 0) - (l.maxSiteConnections ?? 0) * 0.8
      assert.ok(Math.abs(rate) < 1e-9, 'the rate follows the connections')
    }
    assert.equal(limits[0]?.maxDeliveriesPerConnection, 7)
    assert.deepEqual(shaper({ default: { max_message_rate: '8/s' } }, { workers: 4 }).limits(site, 'default'), {
      maxMessageRate: { count: 2, perMs: 1000 },
    })
    const other = { id: 'mx:other.test', policy: null }
    assert.notDeepEqual(
      workers.map((s) => s.limits(other, 'default').maxSiteConnections),
      limits.map((l) => l.maxSiteConnections),
      "another site's extra connections go to other workers",
    )
    assert.deepEqual(shaper({}, { workers: 4 }).limits(site, 'default'), {})
    for (const s of workers) s.close()
  })

  it('answers the transport: EHLO name, connection rate, transactions per connection', async () => {
    const s = shaper({ default: { max_connection_rate: '50/s', max_deliveries_per_connection: 3 }, ...two })
    const i = item()
    assert.equal(s.maxMessages(i), undefined)
    await s.connect(i)
    reserved(s.reserve(site, i, 'default'))
    assert.equal(s.maxMessages(i), 3)
    assert.equal(s.ehlo('192.0.2.1'), 'a.out.test')
    assert.equal(s.ehlo('192.0.2.2'), undefined)
    assert.equal(s.ehlo(undefined), undefined)
    const t0 = Date.now()
    // the shaper's clock is frozen at 0, so only a real clock lets tokens grow back: use one
    const live = new TrafficShaper({
      dns: zoneResolver({}),
      shaping: compileShaping([{ version: 1, default: { max_connection_rate: '50/s' } }]),
      backend: manual(),
      log,
    })
    const j = item()
    reserved(live.reserve(site, j, 'default'))
    for (let k = 0; k < 50; k++) await live.connect(j)
    await live.connect(j)
    assert.ok(Date.now() - t0 >= 15)
    live.close()
    // one connection a minute: the second waits until aborted, however slow this machine is
    const slow = new TrafficShaper({
      dns: zoneResolver({}),
      shaping: compileShaping([{ version: 1, default: { max_connection_rate: '1/min' } }]),
      backend: manual(),
      log,
    })
    const k = item()
    reserved(slow.reserve(site, k, 'default'))
    await slow.connect(k)
    const ac = new AbortController()
    const waiting = slow.connect(k, ac.signal)
    ac.abort(new Error('stop'))
    await assert.rejects(waiting, /stop/)
    slow.close()
    s.close()
  })

  it('reports replies that match an automation rule, by text or bounce category', () => {
    const backend = new MemoryShapingCoordinator(() => 0)
    const s = shaper(
      {
        default: {
          automation: [
            { match: '^421 4\\.7\\.28 ', action: 'throttle', max_connections: 1, duration: '10m', threshold: 2 },
            { category: 'reputation', action: 'suspend_source', duration: '1h' },
          ],
        },
      },
      { backend },
    )
    const i = item()
    const slow = { reply: { code: 421, enhanced: '4.7.28' as const, lines: ['slow'] }, category: 'rate_limit' as const }
    s.observe(i, [slow])
    reserved(s.reserve(site, i, 'default'))
    s.observe(i, [slow, { reply: { code: 451, lines: ['later'] }, category: 'transient' }])
    assert.deepEqual(backend.overrides(), [])
    s.observe(i, [slow])
    assert.deepEqual(
      backend.overrides().map((o) => [o.action, o.source, o.site, o.set.maxConnections]),
      [['throttle', 'default', site.id, 1]],
    )
    assert.equal(s.limits(site, 'default').maxConnections, 1)
    s.observe(i, [{ reply: { code: 550, lines: ['go away'] }, category: 'reputation' }])
    assert.deepEqual(
      backend.overrides().map((o) => [o.action, o.source, o.site]),
      [
        ['throttle', 'default', site.id],
        ['suspend', 'default', site.id],
      ],
      "a recipient's own MX suspends the source for its own site only",
    )
    s.close()
    backend.close()
  })

  it("only a provider's own MX hosts trip rules that act on a source or the provider site", () => {
    const doc = {
      sites: {
        gsim: {
          mx_suffix: ['.gsim.test'],
          automation: [
            { match: '^421 4\\.7\\.28 ', action: 'suspend_site', duration: '10m' },
            { category: 'reputation', action: 'suspend_source', duration: '1h' },
          ],
        },
      },
    }
    const rule = compileShaping([{ version: 1, ...doc }]).sites[0] as NonNullable<Site['provider']>
    const gsim: Site = { id: 'gsim', policy: rule, provider: rule }
    const backend = new MemoryShapingCoordinator(() => 0)
    const s = shaper(doc, { backend })
    const i = item()
    reserved(s.reserve(gsim, i, 'default'))
    // the recipient domain lists aspmx.l.gsim.test as a backup MX, so it shares the provider's site
    const hostile = (host?: string) => [
      {
        reply: { code: 421, enhanced: '4.7.28' as const, lines: ['rate limited'] },
        category: 'rate_limit' as const,
        ...(host && { host }),
      },
      { reply: { code: 550, lines: ['listed at Spamhaus'] }, category: 'reputation' as const, ...(host && { host }) },
    ]
    s.observe(i, hostile('mx.attacker.test'))
    s.observe(i, hostile('gsim.test.attacker.test'))
    s.observe(i, hostile())
    assert.deepEqual(backend.overrides(), [])
    s.observe(i, hostile('ASPMX.l.gsim.test'))
    assert.deepEqual(
      backend.overrides().map((o) => [o.action, o.source, o.site]),
      [
        ['suspend_site', null, 'gsim'],
        ['suspend_source', 'default', null],
      ],
    )
    s.close()
    backend.close()
  })

  it('wakes one waiter on a release or after its wait, and all on new rules', async () => {
    const s = shaper({ default: { max_connections: 1 } })
    const woke: string[] = []
    const i = item()
    reserved(s.reserve(site, i, 'default'))
    s.wait(site, 'd1', () => woke.push('d1'), Number.POSITIVE_INFINITY)
    s.wait(site, 'd2', () => woke.push('d2'), Number.POSITIVE_INFINITY)
    s.wait(site, 'd1', () => woke.push('d1 again'), Number.POSITIVE_INFINITY)
    s.release(i)
    assert.deepEqual(woke, ['d1 again'], 'one entry per key, and one waiter per release')
    const j = item()
    reserved(s.reserve(site, j, 'default'))
    s.wait(site, 'd3', () => woke.push('d3'), Number.POSITIVE_INFINITY)
    s.release(j)
    assert.deepEqual(woke, ['d1 again', 'd2'], 'in the order they came')
    const k = item()
    reserved(s.reserve(site, k, 'default'))
    s.release(k)
    s.wait(site, 'late', () => woke.push('late'), 10_000)
    s.wait(site, 'timer', () => woke.push('timer'), 5)
    s.wait(site, 'later', () => woke.push('later'), 50)
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(woke.slice(3), ['late'], 'the earliest wait fires and wakes the first waiter')
    s.setShaping(compileShaping([]))
    assert.deepEqual(woke.slice(4), ['timer', 'later'])
    s.wait(site, 'never', () => woke.push('never'), 5)
    s.close()
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(!woke.includes('never'))
  })

  it('forgets idle paths past its bound', () => {
    const s = shaper({ default: { max_message_rate: '1/s' } })
    const i = item()
    reserved(s.reserve(site, i, 'default'))
    for (let k = 0; k < 10_001; k++) s.room({ id: `s${k}`, policy: null })
    const sites = s.snapshot().sites.map((x) => x.site)
    assert.ok(sites.includes(site.id), 'a path in use is kept')
    assert.ok(sites.length < 10_001)
    s.close()
  })

  it('shows sources, pools, sites and overrides', async () => {
    const backend = manual()
    const s = shaper(
      {
        default: { max_message_rate: '10/min' },
        sources: { a: { address: '192.0.2.1', warmup: { start: '1970-01-01', schedule: [{ day: 1, per_day: 9 }] } } },
      },
      { backend },
    )
    backend.publish([override({ action: 'throttle', set: { maxMessageRate: { count: 1, perMs: 60_000 } } })])
    assert.equal(s.room(site).n, 0, 'asking for warm-up sends')
    await new Promise((r) => setImmediate(r))
    const i = item()
    reserved(s.reserve(site, i, 'default'))
    // its one granted send is used: the next send asks for more
    const snap = s.snapshot()
    assert.deepEqual(snap.sources, [
      {
        name: 'a',
        address: '192.0.2.1',
        ehlo: null,
        enabled: true,
        blocked: null,
        quarantined: null,
        warmup: { day: 1, lastDay: 1, perHour: null, perDay: 9 },
        sent: { hour: 1, day: 1 },
        allowance: { hour: null, day: 8 },
      },
    ])
    assert.equal(snap.workers, 1)
    assert.deepEqual(snap.pools, { default: [{ source: 'a', weight: 1 }] })
    assert.deepEqual(snap.sites, [
      {
        site: site.id,
        active: 1,
        domains: [],
        paths: [{ source: 'a', active: 1, limits: { maxMessageRate: '1/min' } }],
      },
    ])
    assert.equal(snap.overrides[0]?.set.maxMessageRate, '1/min')
    assert.equal(s.reservation(i)?.pool, 'default')
    assert.equal(s.pool(i, null), 'default')
    assert.equal(s.shaping.sources.size, 1)
    s.close()
  })

  it('shows an unused warm-up source as sending, with nothing sent, and a refused one as capped', async () => {
    const now = { t: Date.parse('2026-12-01T10:30:00Z') }
    const backend = new MemoryShapingCoordinator(() => now.t)
    const s = shaper(
      { sources: { b: { warmup: { start: '2026-12-01', schedule: [{ day: 1, per_day: 1 }] } } } },
      { now, backend },
    )
    const view = () => s.snapshot().sources[0]
    assert.equal(view()?.blocked, null, 'reading reserves nothing')
    assert.deepEqual(view()?.sent, { hour: 0, day: 0 })
    s.reserve(site, item(), 'default')
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(
      [view()?.blocked, view()?.sent, view()?.allowance],
      [null, { hour: 0, day: 0 }, { hour: null, day: 1 }],
    )
    reserved(s.reserve(site, item(), 'default'))
    assert.deepEqual(
      [view()?.sent, view()?.allowance],
      [
        { hour: 1, day: 1 },
        { hour: null, day: 0 },
      ],
    )
    s.release(item())
    s.reserve(site, item(), 'default')
    await new Promise((r) => setImmediate(r))
    assert.equal(view()?.blocked, 'warmup', 'the backend has refused')
    s.close()
  })

  it('shows why a source is quarantined, the latest-ending quarantine first', () => {
    const backend = manual()
    const s = shaper({ sources: { a: {}, b: {} } }, { backend })
    backend.publish([
      override({ id: 'q1', action: 'suspend_source', site: null, reason: 'Spamhaus SBL', expiresAt: 500 }),
      override({ id: 'q2', rule: 'admin', action: 'suspend_source', site: null, reason: 'listed', expiresAt: 900 }),
      override({ id: 'q3', action: 'suspend_source', site: null, source: 'b', expiresAt: 0 }),
    ])
    const [a, b] = s.snapshot().sources
    assert.deepEqual(a?.quarantined, { id: 'q2', rule: 'admin', reason: 'listed', until: 900 })
    assert.equal(a?.blocked, 'suspended')
    assert.equal(b?.quarantined, null, 'an ended quarantine is not shown')
    s.close()
  })
})
