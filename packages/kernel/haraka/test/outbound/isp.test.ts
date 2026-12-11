import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { definePluginFor } from '#core'
import type { OutboundHooks } from '#queue'
import { waitFor } from '@haraka/testing'
import { type IspSink, startIspSink } from '../../../../../conformance/outbound/isp-sink.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { MemoryShapingCoordinator } from '../../src/outbound/index.ts'
import { enqueue, harness } from './support/harness.ts'

const STALL_MS = 2

/**
 * The shaper's time without the stalls of this process: real time, but a stall (a busy machine, a long turn of the
 * event loop) counts as at most STALL_MS. A worker's one-token burst loses every ms its timer fires late, so in real
 * time a busy machine lowers the rate; in this time it does not, and a rate below the limit is the shaper's own.
 */
function stallFreeClock() {
  let real = Date.now()
  let now = real
  const tick = setInterval(() => {
    const t = Date.now()
    now += Math.min(t - real, STALL_MS)
    real = t
  }, 1)
  return { now: () => now, stop: () => clearInterval(tick) }
}

/**
 * The shaping oracle (bulk-outbound plan §8): a simulated ISP with three provider sites serving 50 domains, and the
 * real runner, SMTP transport and shaper delivering to it.
 */
describe('simulated ISP: traffic shaping', () => {
  let isp: IspSink
  before(async () => {
    isp = await startIspSink([
      { name: 'gsim', mx: ['alt1.mx.gsim.test', 'alt2.mx.gsim.test'], domains: 30 },
      { name: 'msim', mx: ['in.msim.test'], domains: 10 },
      { name: 'ysim', mx: ['mta5.ysim.test', 'mta6.ysim.test'], domains: 10 },
    ])
  })
  after(() => isp.close())
  const site = (name: string) => {
    const s = isp.sites.get(name)
    assert.ok(s)
    return s
  }
  const sites = { gsim: { mx_suffix: ['.gsim.test'] }, ysim: { mx_suffix: ['.ysim.test'] } }

  it('holds 30 domains that share an MX to one site limit, while other sites run alongside', async () => {
    const g = site('gsim')
    const m = site('msim')
    g.holdMs = 20
    m.holdMs = 20
    const h = harness({
      zone: isp.zone,
      ports: isp.ports,
      settings: { maxPerDestination: 5, maxConnections: 50 },
      shaping: { sites: { ...sites, gsim: { ...sites.gsim, max_connections: 3 } }, default: { max_connections: 5 } },
    })
    for (const d of g.domains) for (let i = 0; i < 2; i++) await enqueue(h.store, { to: [`u${i}@${d}`] })
    for (const d of m.domains) await enqueue(h.store, { to: [`u@${d}`] })
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'all delivered', { timeoutMs: 30_000 })
    await h.close()
    g.holdMs = 0
    m.holdMs = 0
    assert.equal(h.runner.counts.delivered, 70)
    assert.equal(g.stats.peak, 3, 'one limit for the whole site, never one per domain')
    assert.ok(m.stats.peak >= 2, `msim was not starved: peak ${m.stats.peak}`)
  })

  it('shares a busy site fairly: a huge campaign does not starve a small one, and weights split the share', async () => {
    const g = site('gsim')
    const order: string[] = []
    const watch = definePluginFor<OutboundHooks>()({
      name: 'order',
      hooks: {
        delivered: (ctx) => {
          const d = ctx.delivery.item.destination
          order.push(`${d.tenant ?? '-'}/${d.campaign ?? '-'}`)
        },
      },
    })
    const [d0, d1] = g.domains
    g.stats.peak = g.stats.open
    const h = harness({
      zone: isp.zone,
      ports: isp.ports,
      plugins: [watch],
      settings: { maxPerDestination: 5, fairWeights: new Map([['acme/big', 3]]) },
      shaping: { sites: { ...sites, gsim: { ...sites.gsim, max_connections: 1 } } },
    })
    for (let i = 0; i < 40; i++) await enqueue(h.store, { to: [`b${i}@${d0}`], tenant: 'acme', campaign: 'big' })
    for (let i = 0; i < 40; i++) await enqueue(h.store, { to: [`o${i}@${d0}`], tenant: 'acme', campaign: 'other' })
    for (let i = 0; i < 4; i++) await enqueue(h.store, { to: [`t${i}@${d0}`], tenant: 'shop' })
    for (let i = 0; i < 4; i++) await enqueue(h.store, { to: [`x${i}@${d1}`] })
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'all delivered', { timeoutMs: 30_000 })
    await h.close()
    assert.equal(g.stats.peak, 1)
    // queued last behind 80 campaign messages, the small tenant gets its weight's share of the site from the start
    assert.ok(order.lastIndexOf('shop/-') < 30, `the small tenant is not starved: ${order}`)
    assert.ok(order.lastIndexOf('-/-') < 30, `nor the mail to the site's other domain: ${order}`)
    const first = order.slice(0, 20)
    const count = (k: string) => first.filter((o) => o === k).length
    assert.ok(count('acme/big') >= 2 * count('acme/other'), `weight 3 against 1: ${first}`)
    assert.ok(count('acme/other') >= 1, `weight 1 still sends: ${first}`)
  })

  it('weighs the share of the whole site: a campaign to many of its domains does not crowd out one to a single domain', async () => {
    const g = site('gsim')
    const order: string[] = []
    const watch = definePluginFor<OutboundHooks>()({
      name: 'order',
      hooks: { delivered: (ctx) => void order.push(ctx.delivery.item.destination.campaign ?? '-') },
    })
    g.stats.peak = g.stats.open
    const h = harness({
      zone: isp.zone,
      ports: isp.ports,
      plugins: [watch],
      settings: { maxPerDestination: 5 },
      shaping: { sites: { ...sites, gsim: { ...sites.gsim, max_connections: 1 } } },
    })
    for (const d of g.domains.slice(1))
      for (let i = 0; i < 2; i++) await enqueue(h.store, { to: [`b${i}@${d}`], campaign: 'wide' })
    for (let i = 0; i < 6; i++) await enqueue(h.store, { to: [`n${i}@${g.domains[0]}`], campaign: 'narrow' })
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'all delivered', { timeoutMs: 30_000 })
    await h.close()
    assert.equal(g.stats.peak, 1)
    // equal weights: the one-domain campaign gets half the site's turns, not one in thirty
    assert.ok(order.lastIndexOf('narrow') < 16, `${order}`)
  })

  it('backs off on repeated 421 4.7.28 within one second, and delivers again once the override expires', async () => {
    const g = site('gsim')
    const before = g.stats.connections
    const acceptedBefore = g.stats.accepted.get('out.test') ?? 0
    let throttling = true
    g.behaviour = (cmd) =>
      throttling && cmd === 'RCPT'
        ? { code: 421, enhanced: '4.7.28', lines: ['unusual rate of mail, slow down'] }
        : undefined
    const backend = new MemoryShapingCoordinator()
    const h = harness({
      zone: isp.zone,
      ports: isp.ports,
      shapingBackend: backend,
      settings: { retryScheduleMs: [50, 50, 50, 50, 50] },
      shaping: {
        sites: {
          ...sites,
          gsim: {
            ...sites.gsim,
            max_connections: 1,
            automation: [
              { match: '^421 4\\.7\\.28 ', threshold: 3, window: '1m', action: 'suspend_site', duration: '400ms' },
            ],
          },
        },
      },
    })
    for (const d of g.domains.slice(0, 10)) await enqueue(h.store, { to: [`u@${d}`] })
    const t0 = Date.now()
    h.runner.start()
    await waitFor(() => backend.overrides().length === 1, 'the site is suspended')
    assert.ok(Date.now() - t0 < 1000, 'backoff within one second')
    const [o] = backend.overrides()
    assert.deepEqual([o?.action, o?.site, o?.triggers], ['suspend_site', 'gsim', 1])
    throttling = false
    const during = g.stats.connections
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(g.stats.connections, during, 'no connection to the site while it is suspended')
    // the three throttled messages wait out the throttle class's own retry minimum (10 min); the rest go now
    await waitFor(() => h.store.size === 3, 'delivered after the override expired', { timeoutMs: 10_000 })
    assert.ok(Date.now() - t0 >= 400)
    assert.equal((g.stats.accepted.get('out.test') ?? 0) - acceptedBefore, 7)
    assert.deepEqual(backend.overrides(), [])
    await h.close()
    backend.close()
    g.behaviour = () => undefined
    assert.ok(g.stats.connections - before >= 4)
  })

  it('takes a blocklisted source out of its pool and moves its traffic to the others', async () => {
    const y = site('ysim')
    y.behaviour = (cmd, s) =>
      cmd === 'MAIL' && s.ehlo === 'a.out.test'
        ? { code: 554, enhanced: '5.7.1', lines: ['Service unavailable; client host blocked using zen.spamhaus.org'] }
        : undefined
    const backend = new MemoryShapingCoordinator()
    const h = harness({
      zone: isp.zone,
      ports: isp.ports,
      shapingBackend: backend,
      dropLocalAddress: true,

      shaping: {
        sites,
        default: {
          max_connections: 1,
          automation: [
            { match: 'blocked using .*spamhaus', threshold: 2, window: '1h', action: 'suspend_source', duration: '1h' },
          ],
        },
        sources: {
          a: { address: '192.0.2.1', ehlo: 'a.out.test' },
          b: { address: '192.0.2.2', ehlo: 'b.out.test' },
        },
      },
    })
    for (let i = 0; i < 20; i++) await enqueue(h.store, { to: [`u${i}@${y.domains[i % y.domains.length]}`] })
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'all done', { timeoutMs: 15_000 })
    await h.close()
    backend.close()
    y.behaviour = () => undefined
    assert.deepEqual(
      backend.overrides().map((o) => [o.action, o.source]),
      [['suspend_source', 'a']],
    )
    assert.equal(y.stats.refused.get('a.out.test'), 2, 'two blocks, then a is out of rotation')
    assert.equal(y.stats.accepted.get('a.out.test') ?? 0, 0)
    assert.equal(y.stats.accepted.get('b.out.test'), 18)
    assert.equal(h.runner.counts.delivered, 18)
  })

  it("keeps a site's whole message rate over several workers while their leases wait on the store", async (ctx) => {
    const m = site('msim')
    const clock = stallFreeClock()
    ctx.after(clock.stop)
    const at: number[] = []
    m.behaviour = (cmd) => void (cmd === 'DATA-END' && at.push(clock.now()))
    const store = memoryQueue()
    // a write transaction several processes contend for (the SQLite queue): the lease of each fill takes a while
    const lease = store.lease.bind(store)
    store.lease = async (...args) => {
      await new Promise((r) => setTimeout(r, 30))
      return lease(...args)
    }
    // 15/s per worker: a burst of one token each
    const workers = Array.from({ length: 8 }, (_, i) =>
      harness({
        zone: isp.zone,
        ports: isp.ports,
        store,
        shapingNow: clock.now,
        settings: { maxPerDestination: 100, maxConnections: 100 },
        shaping: { sites: { msim: { mx_suffix: ['.msim.test'], max_message_rate: '120/s' } } },
        workers: { worker: i + 1, of: 8 },
      }),
    )
    for (let i = 0; i < 360; i++) await enqueue(store, { to: [`u${i}@${m.domains[i % m.domains.length]}`] })
    for (const h of workers) h.runner.start()
    await waitFor(() => store.size === 0, 'all delivered', { timeoutMs: 30_000 })
    for (const h of workers) await h.close()
    await store.close()
    m.behaviour = () => undefined
    const first = at[0] as number
    const perSecond = new Map<number, number>()
    for (const t of at)
      perSecond.set(Math.floor((t - first) / 1000), (perSecond.get(Math.floor((t - first) / 1000)) ?? 0) + 1)
    const rate = (at.length - 1) / (((at.at(-1) as number) - first) / 1000)
    // a token lost to every lease gives 80/s
    assert.ok(rate >= 0.9 * 120, `${rate.toFixed(1)}/s of 120/s: ${[...perSecond.values()]}`)
    assert.ok(
      Math.max(...perSecond.values()) <= 120 + 8,
      `at most one token per worker over: ${[...perSecond.values()]}`,
    )
  })
})
