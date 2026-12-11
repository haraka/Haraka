import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TraceId } from 'haraka/core'
import type { AttemptEnd, Destination, QueueItem } from 'haraka/queue'
import { waitFor } from '@haraka/testing'
import { assertLogIds, LogCapture, marksFromChannels, writerSource } from '../../../../../tools/log-ids/index.ts'
import {
  createDeliverService,
  type DeliverService,
  LOCAL_RETRY_SCHEDULE,
  startLocalDelivery,
} from '../../src/deliver/index.ts'
import { toAddress } from '../../src/deliver/address.ts'
import { memoryDirectory } from './support/directory.ts'
import { bodyOf, counts, eventSummary, localEvents, logger, memoryStore } from './support/harness.ts'
import { memoryQueue } from './support/memory-queue.ts'

const LOCAL: Destination = { class: 'local', domain: 'store', transport: 'store', relay: null }
const REMOTE: Destination = { class: 'remote', domain: 'elsewhere.test', transport: 'smtp', relay: null }

function setup(onLine?: (l: string) => void) {
  const directory = memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@example.com'] },
      { name: 'carol', emails: ['carol@example.com'] },
    ],
    domains: [{ name: 'example.com' }],
  })
  const store = memoryStore()
  const { log, lines } = logger(onLine)
  const deliver = createDeliverService({ directory, store, log })
  return { directory, store, log, lines, deliver, queue: memoryQueue() }
}

const enqueue = (q: ReturnType<typeof memoryQueue>, rcpts: string[], destination = LOCAL) =>
  q.enqueue({
    traceId: 't' as TraceId,
    tenant: null,
    mailFrom: toAddress('sender@example.net'),
    mailParams: {},
    rcpts: rcpts.map((r) => ({ address: toAddress(r), params: {}, destination })),
    notes: {},
    origin: { session: null, txn: null, remoteIp: null, auth: null },
    dsn: {},
    body: bodyOf(),
  })

describe('startLocalDelivery', () => {
  it('ends each attempt with one event per recipient, retries the deferred ones only, then completes', async () => {
    const s = setup()
    s.directory.failing.add('carol@example.com')
    const ends: { item: QueueItem; ends: readonly AttemptEnd[] }[] = []
    const w = startLocalDelivery({
      queue: s.queue,
      deliver: s.deliver,
      log: s.log,
      retrySchedule: [0.05],
      onAttemptEnd: (item, e) => {
        ends.push({ item, ends: e })
        s.directory.failing.clear()
      },
    })
    const [item] = await enqueue(s.queue, ['alice@example.com', 'nobody@example.com', 'carol@example.com'])
    await waitFor(() => ends.length === 2, 'two attempts')
    await w.close()
    const first = ends[0]?.ends ?? []
    assert.deepEqual(
      first.map((e) => e.event),
      ['delivered', 'bounce', 'deferred'],
    )
    const covered = first.flatMap((e) =>
      e.event === 'delivered'
        ? e.report.delivered
        : e.event === 'bounce'
          ? e.rcpts
          : e.event === 'deferred'
            ? e.info.rcpts
            : [],
    )
    assert.deepEqual(covered.map((r) => r.address.address).sort(), [
      'alice@example.com',
      'carol@example.com',
      'nobody@example.com',
    ])
    const bounce = first[1]
    assert.equal(bounce?.event === 'bounce' && bounce.error.enhanced, '5.1.1')
    assert.equal(first[2]?.event === 'deferred' && first[2].info.delayMs, 50)
    assert.deepEqual(
      ends[1]?.ends.map((e) => [e.event, e.event === 'delivered' && e.report.delivered.map((r) => r.address.address)]),
      [['delivered', ['carol@example.com']]],
    )
    assert.deepEqual(
      s.queue.log.map((l) => [l.op, l.rcpts.map((r) => r.status).join()]),
      [
        ['defer', 'delivered,bounced,deferred'],
        ['complete', 'delivered,bounced,delivered'],
      ],
    )
    assert.equal(await s.queue.get(item?.id as never), null)
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1 })
    assert.deepEqual(await counts(s.store, 'carol'), { INBOX: 1 })
  })

  it('bounces a recipient still deferred at the end of the retry schedule with 5.4.7', async () => {
    const s = setup()
    s.directory.failing.add('carol@example.com')
    const ends: { item: QueueItem; ends: readonly AttemptEnd[] }[] = []
    const w = startLocalDelivery({
      queue: s.queue,
      deliver: s.deliver,
      log: s.log,
      retrySchedule: [],
      onAttemptEnd: (item, e) => ends.push({ item, ends: e }),
    })
    await enqueue(s.queue, ['carol@example.com'])
    await waitFor(() => ends.length === 1, 'the attempt')
    await w.close()
    const rcpt = s.queue.log[0]?.rcpts[0]
    assert.equal(rcpt?.status, 'bounced')
    assert.equal(rcpt?.lastReply?.enhanced, '5.4.7')
    assert.match(rcpt?.lastReply?.lines[0] ?? '', /Delivery time expired: <carol@example.com>: directory unavailable/)
    assert.equal(rcpt?.dsn?.status, '5.4.7')
    assert.equal(LOCAL_RETRY_SCHEDULE.length > 0, true)
  })

  it('takes only its traffic classes and respects the concurrency limit', async () => {
    const s = setup()
    let active = 0
    let peak = 0
    let done = 0
    const { promise: both, resolve: bothStarted } = Promise.withResolvers<void>()
    const slow: DeliverService = {
      async deliver(item, body, signal) {
        active++
        peak = Math.max(peak, active)
        if (active === 2) bothStarted()
        await both
        try {
          return await s.deliver.deliver(item, body, signal)
        } finally {
          active--
          done++
        }
      },
    }
    await enqueue(s.queue, ['alice@example.com'], REMOTE)
    for (let i = 0; i < 5; i++) await enqueue(s.queue, ['alice@example.com'])
    const w = startLocalDelivery({ queue: s.queue, deliver: slow, log: s.log, concurrency: 2 })
    await enqueue(s.queue, ['alice@example.com'], REMOTE)
    await waitFor(() => done === 5, 'five deliveries')
    await w.drain(1000)
    assert.equal(peak, 2)
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 5 })
    assert.equal((await s.queue.stats()).items, 2)
  })

  it('waits for future items with a timer, not by polling', async () => {
    const s = setup()
    const [item] = await enqueue(s.queue, ['alice@example.com'])
    const [lease] = await s.queue.lease(LOCAL, 1, 1000)
    await s.queue.defer(lease as never, Date.now() + 200, (item as QueueItem).rcpts)
    const ready: unknown[] = []
    const queue = {
      ...s.queue,
      ready: async (signal?: AbortSignal) => {
        const r = await s.queue.ready(signal)
        ready.push(r)
        return r
      },
    }
    const w = startLocalDelivery({ queue, deliver: s.deliver, log: s.log })
    await waitFor(() => s.queue.log.length === 2, 'the deferred item delivered')
    await w.close()
    // Polling would call ready() dozens of times in 200 ms; a timer needs a few (wake-ups under load add one or two).
    assert.ok(ready.length <= 5, `ready() called ${ready.length} times`)
  })

  it('defers when the body or the delivery fails, and logs a lost lease', async () => {
    const s = setup()
    const ends: { item: QueueItem; ends: readonly AttemptEnd[] }[] = []
    s.queue.failBody = true
    const w = startLocalDelivery({
      queue: s.queue,
      deliver: s.deliver,
      log: s.log,
      onAttemptEnd: (item, e) => ends.push({ item, ends: e }),
    })
    await enqueue(s.queue, ['alice@example.com'])
    await waitFor(() => ends.length === 1, 'the attempt')
    await w.close()
    const rcpt = s.queue.log[0]?.rcpts[0]
    assert.equal(rcpt?.status, 'deferred')
    assert.equal(rcpt?.lastReply?.enhanced, '4.3.0')
    assert.equal(s.queue.log[0]?.nextAttemptAt !== undefined, true)

    const t = setup()
    const empty: DeliverService = { deliver: async () => new Map() }
    const lost = {
      ...t.queue,
      complete: async () => {
        throw new Error('lease lost')
      },
    }
    let attempts = 0
    const counting: DeliverService = {
      deliver: async (...a) => {
        attempts++
        return t.deliver.deliver(...a)
      },
    }
    const w2 = startLocalDelivery({ queue: lost, deliver: counting, log: t.log })
    await enqueue(t.queue, ['alice@example.com'])
    await waitFor(() => t.lines.some((l) => l.includes('could not record the attempt')), 'the lost lease logged')
    await w2.close()
    assert.equal(attempts, 1)

    const u = setup()
    const w3 = startLocalDelivery({ queue: u.queue, deliver: empty, log: u.log })
    await enqueue(u.queue, ['alice@example.com'])
    await waitFor(() => u.queue.log.length === 1, 'the attempt recorded')
    await w3.close()
    assert.equal(u.queue.log[0]?.rcpts[0]?.lastReply?.lines[0], 'No outcome for recipient')
  })

  it('recovers from a failing queue on the next wake-up', async () => {
    const s = setup()
    s.queue.failReady = true
    const w = startLocalDelivery({ queue: s.queue, deliver: s.deliver, log: s.log })
    await waitFor(
      () => s.lines.some((l) => l.includes('queue unavailable') && l.includes('"scope":"worker:0"')),
      'the queue failure logged in the worker scope',
    )
    s.queue.failReady = false
    await enqueue(s.queue, ['alice@example.com'])
    await waitFor(() => s.queue.log.length === 1, 'the attempt recorded')
    await w.close()
    s.queue.failReady = true
    await s.queue.retryNow({})
  })

  it('drain waits for attempts in flight, then aborts them past the deadline; they defer for an early retry', async () => {
    const s = setup()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const held: DeliverService = {
      async deliver(item, body, signal) {
        await Promise.race([gate, new Promise((_, rej) => signal?.addEventListener('abort', () => rej(signal.reason)))])
        return s.deliver.deliver(item, body, signal)
      },
    }
    const w = startLocalDelivery({ queue: s.queue, deliver: held, log: s.log })
    await enqueue(s.queue, ['alice@example.com'])
    await waitFor(() => w.active === 1, 'an attempt in flight')
    const draining = w.drain(1000)
    release()
    await draining
    assert.equal(s.queue.log[0]?.op, 'complete')

    const t = setup()
    const never: DeliverService = {
      deliver: (_i, _b, signal) => new Promise((_, rej) => signal?.addEventListener('abort', () => rej(signal.reason))),
    }
    const w2 = startLocalDelivery({ queue: t.queue, deliver: never, log: t.log })
    await enqueue(t.queue, ['alice@example.com'])
    await waitFor(() => w2.active === 1, 'an attempt in flight')
    const before = Date.now()
    await w2.drain(20)
    const rec = t.queue.log[0]
    assert.equal(rec?.op, 'defer')
    assert.equal(rec?.rcpts[0]?.lastReply?.enhanced, '4.3.2')
    assert.ok((rec?.nextAttemptAt ?? 0) <= Date.now() && (rec?.nextAttemptAt ?? 0) >= before)
    assert.ok(t.lines.some((l) => l.includes('attempt interrupted by shutdown')))
    await enqueue(t.queue, ['alice@example.com'])
    assert.equal(w2.active, 0)
  })

  it('every worker line carries a queue id or the worker scope', async () => {
    const source = writerSource()
    const capture = new LogCapture([source])
    const stop = marksFromChannels(capture)
    try {
      const s = setup(source.write)
      const ends: { item: QueueItem; ends: readonly AttemptEnd[] }[] = []
      const w = startLocalDelivery({
        queue: s.queue,
        deliver: s.deliver,
        log: s.log,
        onAttemptEnd: (item, e) => ends.push({ item, ends: e }),
      })
      await enqueue(s.queue, ['alice@example.com', 'nobody@example.com'])
      await waitFor(() => ends.length === 1, 'the attempt')
      await w.close()
      capture.stop()
      assert.ok(capture.lines.some((l) => l.includes('attempt 1: 1 delivered, 1 bounced, 0 deferred')))
      assertLogIds(capture)
    } finally {
      stop()
    }
  })
})

describe('startLocalDelivery events (haraka:delivery:local)', () => {
  it('a stored copy publishes delivered; bounced and deferred follow once the attempt is recorded', async () => {
    const got = localEvents()
    try {
      const s = setup()
      s.directory.failing.add('carol@example.com')
      let attempts = 0
      const w = startLocalDelivery({
        queue: s.queue,
        deliver: s.deliver,
        log: s.log,
        retrySchedule: [60],
        onAttemptEnd: () => {
          attempts++
          s.directory.failing.clear()
        },
      })
      const before = Date.now()
      const [item] = await enqueue(s.queue, ['alice@example.com', 'nobody@example.com', 'carol@example.com'])
      await waitFor(() => attempts === 1, 'the attempt')
      await w.close()
      const alice = got[0]?.recipients[0]?.account
      assert.ok(alice)
      assert.deepEqual(got.map(eventSummary), [
        ['delivered', 1, [['alice@example.com', 250, alice, 'INBOX']]],
        ['bounced', 1, [['nobody@example.com', 550, null, null]]],
        ['deferred', 1, [['carol@example.com', 451, null, null]]],
      ])
      assert.deepEqual(
        got.map((m) => [m.item.id, m.messageId, m.nextAttemptAt === undefined]),
        [
          [item?.id, '<m1@example.net>', true],
          [item?.id, '<m1@example.net>', true],
          [item?.id, '<m1@example.net>', false],
        ],
      )
      const next = got[2]?.nextAttemptAt as number
      assert.ok(next >= before + 60_000 && next <= Date.now() + 60_000)
    } finally {
      got.stop()
    }
  })

  it('a recipient deferred past the retry schedule is expired; without a listener nothing is published', async () => {
    const got = localEvents()
    try {
      const s = setup()
      s.directory.failing.add('carol@example.com')
      let attempts = 0
      const w = startLocalDelivery({
        queue: s.queue,
        deliver: s.deliver,
        log: s.log,
        retrySchedule: [],
        onAttemptEnd: () => attempts++,
      })
      await enqueue(s.queue, ['carol@example.com'])
      await waitFor(() => attempts === 1, 'the attempt')
      got.stop()
      await enqueue(s.queue, ['carol@example.com'])
      await waitFor(() => attempts === 2, 'the unobserved attempt')
      await w.close()
      assert.deepEqual(got.map(eventSummary), [['expired', 1, [['carol@example.com', 550, null, null]]]])
      assert.equal(got[0]?.recipients[0]?.reply.enhanced, '5.4.7')
    } finally {
      got.stop()
    }
  })
})

describe('startLocalDelivery contains its own failures (00 §1.3)', () => {
  it('a throwing onAttemptEnd listener and a failing pump are logged at crit and counted, and delivery goes on', async () => {
    const s = setup()
    const counted: string[] = []
    const metrics = {
      counter: () => ({ inc: (labels?: Record<string, string>) => void counted.push(String(labels?.step)) }),
      gauge: () => ({ set() {}, inc() {}, dec() {} }),
      histogram: () => ({ observe() {} }),
    }
    let throws = 1
    const h = startLocalDelivery({
      queue: s.queue,
      deliver: s.deliver,
      log: s.log,
      metrics,
      onAttemptEnd: () => {
        if (throws-- > 0) throw new Error('listener bug')
      },
    })
    await enqueue(s.queue, ['alice@example.com'])
    await waitFor(() => counted.includes('attempt'), 'the listener failure counted')
    await enqueue(s.queue, ['alice@example.com'])
    await waitFor(() => s.queue.log.filter((e) => e.op === 'complete').length === 2, 'two completed attempts')
    await h.close()
    assert.ok(s.lines.some((l) => /local delivery attempt failed/.test(l)))
    const broken = { ...s.queue, ready: () => Promise.reject(new Error('down')) }
    let first = true
    const log = new Proxy(s.log, {
      get(target, prop) {
        if (prop === 'error' && first) {
          first = false
          return () => {
            throw new Error('logger bug')
          }
        }
        return Reflect.get(target, prop)
      },
    })
    const h2 = startLocalDelivery({ queue: broken, deliver: s.deliver, log, metrics })
    await waitFor(() => counted.includes('pump'), 'the pump failure counted')
    await h2.close()
  })
})

describe('startLocalDelivery report (DSNs before the attempt is recorded)', () => {
  it('reports final recipients, including expiry after the retry schedule, before recording them', async () => {
    const s = setup()
    s.directory.failing.add('carol@example.com')
    const reported: { status: string; enhanced: string | undefined; recorded: number }[] = []
    const w = startLocalDelivery({
      queue: s.queue,
      deliver: s.deliver,
      log: s.log,
      retrySchedule: [],
      report: async (_item, rcpts) => {
        for (const r of rcpts)
          reported.push({ status: r.status, enhanced: r.lastReply?.enhanced, recorded: s.queue.log.length })
      },
    })
    await enqueue(s.queue, ['alice@example.com', 'carol@example.com', 'nobody@example.com'])
    await waitFor(() => s.queue.log.length === 1, 'the attempt recorded')
    await w.close()
    assert.deepEqual(reported, [
      { status: 'delivered', enhanced: '2.0.0', recorded: 0 },
      { status: 'bounced', enhanced: '5.4.7', recorded: 0 },
      { status: 'bounced', enhanced: '5.1.1', recorded: 0 },
    ])
  })

  it('leaves the attempt unrecorded when reporting fails, so the lease expires and the item is tried again', async () => {
    const s = setup()
    let calls = 0
    const w = startLocalDelivery({
      queue: s.queue,
      deliver: s.deliver,
      log: s.log,
      leaseMs: 20,
      report: async () => {
        if (++calls === 1) throw new Error('queue full')
      },
    })
    const [item] = await enqueue(s.queue, ['nobody@example.com'])
    await waitFor(() => calls === 1, 'the failed report')
    await new Promise((r) => setTimeout(r, 30))
    // the next wake-up finds the expired lease
    await enqueue(s.queue, ['alice@example.com'])
    await waitFor(() => s.queue.log.filter((l) => l.op === 'complete').length === 2, 'two completed attempts')
    await w.close()
    assert.deepEqual(
      s.queue.log.filter((l) => l.id === item?.id).map((l) => l.op),
      ['expired', 'complete'],
    )
    assert.ok(s.lines.some((l) => l.includes('could not record the attempt')))
  })
})
