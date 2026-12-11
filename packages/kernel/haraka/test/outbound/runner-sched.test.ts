import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { type Cancellable, HarakaError, type Logger, type QueueId } from '#core'
import type { MxHost, OutboundTransport, QueueItem, TlsPolicy } from '#queue'
import { type Sink, startSink } from '../../../../../conformance/outbound/sink.ts'
import { localReply, type TrafficShaper } from '../../src/outbound/index.ts'
import { waitFor } from '@haraka/testing'
import { enqueue, harness, settings } from './support/harness.ts'

const zone = {
  'a.test': { A: ['127.0.0.1'] },
  'b.test': { A: ['127.0.0.1'] },
  'src.test': { A: ['127.0.0.1'] },
}

/** A transport that holds each delivery for `ms` (or until `hold` settles) and records how many ran at once. */
function slowTransport(
  ms: number | Promise<void>,
  outcome: (item: QueueItem, n: number) => 'delivered' | 'deferred' | 'throw' | 'throttle' = () => 'delivered',
) {
  let now = 0
  let n = 0
  const starts: number[] = []
  const t: OutboundTransport & { peak: number; starts: number[] } = {
    name: 'slow',
    peak: 0,
    starts,
    async deliver(
      item: QueueItem,
      _mx: readonly MxHost[],
      _tls: TlsPolicy | null,
      body: ReadableStream<Uint8Array>,
      _log: Logger,
      signal?: Cancellable,
    ) {
      await body.cancel()
      now++
      starts.push(now)
      t.peak = Math.max(t.peak, now)
      const which = outcome(item, n++)
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = typeof ms === 'number' ? setTimeout(resolve, ms) : void ms.then(resolve)
          ;(signal as AbortSignal | undefined)?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          })
        })
      } finally {
        now--
      }
      if (which === 'throw') throw new Error('transport bug')
      const reply =
        which === 'delivered'
          ? { code: 250, lines: ['ok'] }
          : which === 'throttle'
            ? { code: 421, enhanced: '4.7.0' as const, lines: ['slow down'] }
            : localReply(451, '4.4.1', 'later')
      return {
        results: item.rcpts.map((rcpt) => ({
          rcpt,
          outcome: which === 'delivered' ? ('delivered' as const) : ('deferred' as const),
          reply,
        })),
        report: null,
      }
    },
  }
  return t
}

const slowDest = { transport: 'slow', relay: { host: 'a.test', port: 25 } }

describe('scheduler', () => {
  const sinks: Sink[] = []
  after(() => Promise.all(sinks.map((s) => s.close())))

  it("ends an attempt's deadline with the attempt", async () => {
    let seen: AbortSignal | undefined
    const capture: OutboundTransport = {
      name: 'slow',
      async deliver(item, _mx, _tls, body, _log, signal) {
        await body.cancel()
        seen = signal as AbortSignal
        return {
          results: item.rcpts.map((rcpt) => ({ rcpt, outcome: 'delivered', reply: { code: 250, lines: ['ok'] } })),
          report: null,
        }
      },
    }
    const h = harness({ zone, transports: [capture], settings: { leaseMs: 50 } })
    await enqueue(h.store, { to: ['u@a.test'], destination: slowDest })
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'delivered')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(seen?.aborted, false)
    await h.close()
  })

  it('without shaping, shares one destination between tenants and campaigns by weight', async () => {
    const order: string[] = []
    const t = slowTransport(2, (item) => {
      order.push(item.destination.campaign ?? item.destination.tenant ?? '-')
      return 'delivered'
    })
    const h = harness({
      zone,
      transports: [t],
      settings: { maxPerDestination: 2, fairWeights: new Map([['acme', 2]]) },
    })
    for (let i = 0; i < 30; i++)
      await enqueue(h.store, { to: [`b${i}@a.test`], destination: slowDest, campaign: 'big' })
    for (let i = 0; i < 30; i++) await enqueue(h.store, { to: [`t${i}@a.test`], destination: slowDest, tenant: 'acme' })
    for (let i = 0; i < 3; i++) await enqueue(h.store, { to: [`s${i}@a.test`], destination: slowDest, pool: 'x' })
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'all delivered')
    await h.close()
    assert.equal(t.peak, 2)
    // the first fill knows only the queue whose kick came first; from the next one on, every queue takes turns
    const turns = order.slice(2, 18)
    const count = (k: string) => turns.filter((o) => o === k).length
    assert.equal(count('-'), 3, `${order}`)
    assert.ok(count('acme') >= 2 * count('big') - 1, `weight 2 against 1: ${order}`)
  })

  it('keeps concurrent attempts per destination and in total within the limits', async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    const slow = slowTransport(held)
    const h = harness({ zone, transports: [slow], settings: { maxPerDestination: 3, maxConnections: 4 } })
    for (let i = 0; i < 8; i++) await enqueue(h.store, { to: [`u${i}@a.test`], destination: slowDest })
    for (let i = 0; i < 8; i++)
      await enqueue(h.store, {
        to: [`u${i}@b.test`],
        destination: { ...slowDest, relay: { host: 'b.test', port: 25 } },
      })
    h.runner.start()
    await waitFor(() => slow.peak === 4, 'four attempts in flight')
    release()
    await waitFor(() => h.store.size === 0, 'all delivered')
    await h.close()
    assert.equal(slow.peak, 4)
    assert.equal(h.runner.counts.delivered, 16)
  })

  it('limits a traffic class below the destination limit', async () => {
    const slow = slowTransport(20)
    const h = harness({ zone, transports: [slow], settings: { maxPerDestination: 5, classLimits: { bulk: 1 } } })
    for (let i = 0; i < 4; i++)
      await enqueue(h.store, { to: [`u${i}@a.test`], destination: { ...slowDest, class: 'bulk' } })
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'all delivered')
    await h.close()
    assert.equal(slow.peak, 1)
  })

  it('keeps an SMTP destination within its connection limit', async () => {
    const s = await startSink()
    sinks.push(s)
    const h = harness({ zone, ports: { '*': s.port }, settings: { maxPerDestination: 2 } })
    for (let i = 0; i < 10; i++) {
      await enqueue(h.store, { to: [`u${i}@a.test`], destination: { relay: { host: 'a.test', port: 25 } } })
    }
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'all delivered')
    await h.close()
    assert.equal(s.messages.length, 10)
    assert.ok(s.peak() <= 2, `peak ${s.peak()}`)
    assert.ok(h.pool.reused >= 1)
  })

  it('halves a destination limit after a throttle reply', async () => {
    const slow = slowTransport(30, (_item, n) => (n < 4 ? 'throttle' : 'delivered'))
    const h = harness({ zone, transports: [slow], settings: { maxPerDestination: 4, retryScheduleMs: [10, 10] } })
    for (let i = 0; i < 8; i++) await enqueue(h.store, { to: [`u${i}@a.test`], destination: slowDest })
    h.runner.start()
    await waitFor(() => slow.starts.length >= 8, 'eight attempts')
    await h.close()
    assert.ok(Math.max(...slow.starts.slice(4)) <= 2, String(slow.starts))
  })

  it('a crashing transport defers, then quarantines after quarantine_after_crashes', async () => {
    const slow = slowTransport(1, () => 'throw')
    const h = harness({
      zone,
      transports: [slow],
      settings: { quarantineAfterCrashes: 2, retryScheduleMs: [10, 10, 10] },
    })
    const [q] = await enqueue(h.store, { to: ['x@a.test'], destination: slowDest })
    h.runner.start()
    await waitFor(async () => (await h.store.get((q as QueueItem).id))?.quarantined !== undefined, 'quarantine')
    await h.close()
    const item = (await h.store.get((q as QueueItem).id)) as QueueItem
    assert.match(item.quarantined?.reason as string, /2 delivery crashes: transport bug/)
    assert.equal(h.runner.counts.crashed, 2)
    assert.equal(item.rcpts[0]?.status, 'deferred')
    const crit = h.kit.lines.map((l) => JSON.parse(l)).filter((l) => l.level === 'error')
    assert.ok(crit.every((l) => l.queue_id === (q as QueueItem).id))
  })

  it('drain stops leasing and aborts attempts past the deadline; they stay queued', async () => {
    const slow = slowTransport(5000)
    const h = harness({ zone, transports: [slow] })
    await enqueue(h.store, { to: ['x@a.test'], destination: slowDest })
    h.runner.start()
    await waitFor(() => h.runner.active === 1, 'an attempt in flight')
    await h.runner.drain(20)
    assert.equal(h.runner.active, 0)
    assert.equal(h.store.size, 1)
    const [item] = (await h.store.list({}, { limit: 1 })).items
    assert.equal(item?.attempts, 1)
    h.runner.kick(item?.destination as QueueItem['destination'])
    await h.close()
  })

  it('survives a failing store', async () => {
    const h = harness({ zone })
    const store = h.store
    const broken = Object.assign(Object.create(store), {
      lease: () => Promise.reject(new Error('disk gone')),
      ready: () => Promise.reject(new Error('disk gone')),
    })
    const { OutboundRunner } = await import('../../src/outbound/index.ts')
    const runner = new OutboundRunner({
      store: broken,
      kernel: h.kit.kernel,
      transports: new Map(),
      dns: h.dns,
      sts: null,
      tlsReports: null,
      settings: () => settings(),
      log: h.kit.log,
    })
    await enqueue(store, { to: ['x@a.test'] })
    runner.start()
    runner.start()
    await runner.scan()
    runner.kick({ class: 'remote', domain: 'a.test', transport: 'smtp', relay: null })
    const warns = () => h.kit.lines.map((l) => JSON.parse(l)).filter((l) => l.level === 'warn')
    await waitFor(() => warns().some((w) => /lease for a\.test failed: disk gone/.test(w.msg)), 'the failed lease')
    await runner.drain(10)
    await runner.scan()
    await h.close()
    assert.ok(warns().some((w) => /queue scan failed: disk gone/.test(w.msg)))
  })

  it('a failed write of a delivered outcome is tried again: the message is sent once', async () => {
    const slow = slowTransport(1)
    const h = harness({ zone, transports: [slow] })
    const store = h.store
    const complete = store.complete
    let refusals = 2
    store.complete = (...args) =>
      refusals-- > 0
        ? Promise.reject(new HarakaError('QUEUE_IO', 'queue: sorry, too many clients already', { temporary: true }))
        : complete(...args)
    const [item] = await enqueue(store, { to: ['x@a.test'], destination: slowDest })
    h.runner.start()
    await waitFor(() => store.done.includes(item?.id as QueueId), 'the item completed')
    // past the retry schedule (40 ms): a crash-path deferral would have sent it again by now
    await new Promise((r) => setTimeout(r, 200))
    await h.close()
    assert.equal(slow.starts.length, 1)
    assert.equal(h.kit.lines.filter((l) => l.includes('trying again')).length, 2)
    assert.ok(!h.kit.lines.some((l) => l.includes('crashed')))
  })

  it('an outcome the store will not take is left to the lease, never deferred as a crash', async () => {
    const slow = slowTransport(1)
    const h = harness({ zone, transports: [slow], settings: { leaseMs: 300 } })
    const store = h.store
    const defer = store.defer
    const deferred: QueueItem[] = []
    store.defer = (lease, ...rest) => {
      deferred.push(lease.item)
      return defer(lease, ...rest)
    }
    let calls = 0
    store.complete = () => {
      calls++
      return Promise.reject(new HarakaError('QUEUE_IO', 'queue: connection refused', { temporary: true }))
    }
    await enqueue(store, { to: ['x@a.test'], destination: slowDest })
    h.runner.start()
    await waitFor(() => h.kit.lines.some((l) => l.includes('not recorded')), 'the unrecorded outcome')
    h.runner.stop()
    await h.close()
    assert.ok(calls > 1)
    assert.deepEqual(deferred, [])
    assert.ok(!h.kit.lines.some((l) => l.includes('crashed')))

    // a lost lease or an error that is not temporary is not tried again
    for (const err of [
      new HarakaError('QUEUE_LEASE_LOST', 'lease lost', { temporary: true }),
      new HarakaError('QUEUE_CORRUPT', 'bad row'),
    ]) {
      const again = harness({ zone, transports: [slowTransport(1)] })
      let tries = 0
      again.store.complete = () => {
        tries++
        return Promise.reject(err)
      }
      await enqueue(again.store, { to: ['x@a.test'], destination: slowDest })
      again.runner.start()
      await waitFor(() => again.kit.lines.some((l) => l.includes('not recorded')), 'the unrecorded outcome')
      again.runner.stop()
      await again.close()
      assert.equal(tries, 1)
    }
  })

  it('records a crash even when the store then fails', async () => {
    const slow = slowTransport(1, () => 'throw')
    const h = harness({ zone, transports: [slow] })
    const store = h.store
    const defer = store.defer
    let fail = true
    store.defer = (...args) => {
      if (!fail) return defer(...args)
      fail = false
      return Promise.reject(new Error('io'))
    }
    await enqueue(store, { to: ['x@a.test'], destination: slowDest })
    h.runner.start()
    await waitFor(
      () => h.kit.lines.some((l) => l.includes('could not record the crashed attempt')),
      'the crashed attempt log line',
    )
    await h.close()
  })
})

describe('scheduler failures (00 §1.3)', () => {
  it('a failing fill is logged at crit and counted; the runner keeps going', async () => {
    const h = harness({ zone })
    const counted: string[] = []
    const metrics = {
      counter: () => ({ inc: (l?: Record<string, string>) => void counted.push(String(l?.step)) }),
      gauge: () => ({ set() {}, inc() {}, dec() {} }),
      histogram: () => ({ observe() {} }),
    }
    let calls = 0
    const base = settings()
    const { OutboundRunner } = await import('../../src/outbound/index.ts')
    const runner = new OutboundRunner({
      store: h.store,
      kernel: h.kit.kernel,
      transports: new Map(),
      dns: h.dns,
      sts: null,
      tlsReports: null,
      settings: () => {
        if (++calls === 3) throw new Error('settings bug')
        return base
      },
      log: h.kit.log,
      metrics,
    })
    runner.start()
    runner.kick({ class: 'remote', domain: 'a.test', transport: 'smtp', relay: null })
    await waitFor(() => counted.includes('fill'), 'fill failure counted')
    await runner.drain(100)
    await h.close()
    assert.ok(h.kit.lines.some((l) => /outbound fill failed/.test(l) && /"level":"crit"/.test(l)))

    const sites = { peek: () => undefined, resolve: () => Promise.reject(new Error('site bug')) }
    const shaped = new OutboundRunner({
      store: h.store,
      kernel: h.kit.kernel,
      transports: new Map(),
      dns: h.dns,
      sts: null,
      tlsReports: null,
      settings: () => base,
      log: h.kit.log,
      metrics,
      shaper: () => ({ sites }) as unknown as TrafficShaper,
    })
    shaped.start()
    counted.length = 0
    shaped.kick({ class: 'remote', domain: 'a.test', transport: 'smtp', relay: null })
    await waitFor(() => counted.includes('fill'), 'a failed site lookup counted')
    await shaped.drain(100)
  })
})
