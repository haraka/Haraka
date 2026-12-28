import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { test } from 'node:test'
import type { Address, BounceCategory, Clock, QueueId, TraceId } from 'haraka/core'
import type {
  AttemptEnd,
  Destination,
  EnqueueRequest,
  Lease,
  QueueChannels,
  QueueFilter,
  QueueGroup,
  QueueItem,
  QueueRecipient,
  QueueStore,
} from 'haraka/queue'
import { waitFor } from '@haraka/testing'
import { spawnQueueHosts } from './processes.ts'

/** What the store under test reports besides the QueueStore calls: its terminal events (decisions-needed #18). */
export interface QueueOpenOptions {
  readonly clock: Clock
  readonly onAttemptEnd: (item: QueueItem, end: AttemptEnd) => void
}

export interface QueueInstance {
  readonly store: QueueStore
  /** A second store on the same data, open at the same time: another worker. */
  peer(opts: QueueOpenOptions): Promise<QueueStore>
  /** Closes `store` and opens the same data again: a restart. */
  restart(opts: QueueOpenOptions): Promise<QueueStore>
  /** For the cross-process section: a module exporting `openQueue` (QueueHostModule) and the data it opens. */
  readonly host?: { readonly module: string; readonly ref: string }
  destroy(): Promise<void>
}

export interface QueueHarness {
  /** One fresh, empty queue per call. */
  open(opts: QueueOpenOptions): Promise<QueueInstance>
}

export interface TestClock extends Clock {
  advance(ms: number): void
}

/** Wall clock plus an offset tests can move forward. */
export function testClock(): TestClock {
  let offset = 0
  return {
    now: () => Date.now() + offset,
    monotonic: () => performance.now() + offset,
    advance: (ms) => {
      offset += ms
    },
  }
}

/** `user@host`, or `''` for the null sender. */
export function address(addr: string): Address {
  if (addr === '') return { address: '', user: null, host: null, original: '', isNull: () => true, format: () => '<>' }
  const at = addr.lastIndexOf('@')
  const user = addr.slice(0, at)
  const host = addr.slice(at + 1).toLowerCase()
  const normal = `${user}@${host}`
  return { address: normal, user, host, original: addr, isNull: () => false, format: () => `<${normal}>` }
}

export const remote = (domain: string): Destination => ({ class: 'remote', domain, transport: 'smtp', relay: null })

export function bodyStream(text: string | Uint8Array): ReadableStream<Uint8Array> {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text
  return new ReadableStream({
    start(c) {
      // Two chunks, so stores that buffer are exercised across a boundary.
      const mid = Math.ceil(bytes.length / 2)
      if (mid) c.enqueue(bytes.subarray(0, mid))
      if (bytes.length > mid) c.enqueue(bytes.subarray(mid))
      c.close()
    },
  })
}

export interface RequestSpec {
  readonly rcpts: readonly (string | { readonly address: string; readonly destination: Destination })[]
  readonly body?: string | Uint8Array
  readonly priority?: number
  readonly from?: string
  readonly notes?: EnqueueRequest['notes']
  readonly tenant?: string
  readonly campaign?: string
  readonly pool?: string
}

export function request(spec: RequestSpec): EnqueueRequest {
  return {
    traceId: '0af7651916cd43dd8448eb211c80319c' as TraceId,
    tenant: (spec.tenant ?? null) as EnqueueRequest['tenant'],
    ...(spec.campaign === undefined ? {} : { campaign: spec.campaign }),
    ...(spec.pool === undefined ? {} : { pool: spec.pool }),
    mailFrom: address(spec.from ?? 'sender@example.org'),
    mailParams: { BODY: '8BITMIME' },
    rcpts: spec.rcpts.map((r) => {
      const a = typeof r === 'string' ? r : r.address
      const destination = typeof r === 'string' ? remote(a.slice(a.lastIndexOf('@') + 1)) : r.destination
      return { address: address(a), params: {}, destination }
    }),
    notes: spec.notes ?? { spf: 'pass' },
    origin: { session: null, txn: null, remoteIp: '192.0.2.1', auth: null },
    dsn: { ret: 'HDRS' },
    ...(spec.priority === undefined ? {} : { priority: spec.priority }),
    body: bodyStream(spec.body ?? 'Subject: test\r\n\r\nhello\r\n'),
  }
}

export async function readBody(stream: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks).toString()
}

/** Every event per item id, for the terminal-event checks. */
export class EventLog {
  readonly events: { id: QueueId; end: AttemptEnd }[] = []
  readonly onAttemptEnd = (item: QueueItem, end: AttemptEnd): void => {
    this.events.push({ id: item.id, end })
  }
  of(id: QueueId): AttemptEnd[] {
    return this.events.filter((e) => e.id === id).map((e) => e.end)
  }
  /** Per attempt: each recipient address with the event it ended in. */
  outcomes(id: QueueId): Map<number, Map<string, string>> {
    const out = new Map<number, Map<string, string>>()
    for (const end of this.of(id)) {
      const per = out.get(end.attempt) ?? new Map<string, string>()
      out.set(end.attempt, per)
      for (const r of rcptsOf(end)) {
        assert.equal(per.has(r.address.address), false, `${r.address.address} reported twice in attempt ${end.attempt}`)
        per.set(r.address.address, end.event)
      }
    }
    return out
  }
}

export function rcptsOf(end: AttemptEnd): readonly QueueRecipient[] {
  switch (end.event) {
    case 'delivered':
      return end.report.delivered
    case 'bounce':
      return end.rcpts
    default:
      return end.info.rcpts
  }
}

const outcome = (r: QueueRecipient, status: QueueRecipient['status'], code: number): QueueRecipient => ({
  ...r,
  status,
  lastReply: { code, lines: [`${code} ${status}`] },
})
export const delivered = (r: QueueRecipient) => outcome(r, 'delivered', 250)
export const bounced = (r: QueueRecipient) => outcome(r, 'bounced', 550)
export const deferred = (r: QueueRecipient) => outcome(r, 'deferred', 451)

/** Registers node:test cases for every point of the QueueStore contract (store.ts) and AttemptEnd (outbound.ts). */
export function queueStoreConformance(name: string, harness: QueueHarness): void {
  const setup = async () => {
    const clock = testClock()
    const log = new EventLog()
    const opts: QueueOpenOptions = { clock, onAttemptEnd: log.onAttemptEnd }
    const q = await harness.open(opts)
    return { q, store: q.store, clock, log, opts }
  }
  const t = (title: string, fn: (s: Awaited<ReturnType<typeof setup>>) => Promise<void>) =>
    test(`${name} queue: ${title}`, async () => {
      const s = await setup()
      try {
        await fn(s)
      } finally {
        await s.q.destroy()
      }
    })

  t('enqueue splits per destination and is durable when it resolves', async ({ q, store, opts }) => {
    const items = await store.enqueue(
      request({ rcpts: ['a@one.example', 'b@two.example', 'c@One.example'], body: 'X: 1\r\n\r\nbody\r\n' }),
    )
    assert.equal(items.length, 2)
    assert.equal(items[0]?.mailFrom.isNull(), false)
    assert.equal(items[0]?.rcpts[0]?.address.format(), '<a@one.example>')
    const one = items.find((i) => i.destination.domain === 'one.example') as QueueItem
    assert.deepEqual(
      one.rcpts.map((r) => [r.address.address, r.status, r.attempts]),
      [
        ['a@one.example', 'pending', 0],
        ['c@one.example', 'pending', 0],
      ],
    )
    assert.notEqual(items[0]?.id, items[1]?.id)
    assert.equal(one.size, 14)
    assert.equal(one.attempts, 0)
    const again = await q.restart(opts)
    const got = (await again.get(one.id)) as QueueItem
    assert.equal(got.mailFrom.address, 'sender@example.org')
    assert.equal(got.mailFrom.isNull(), false)
    assert.equal(got.rcpts[1]?.address.format(), '<c@one.example>')
    assert.deepEqual(got.mailParams, { BODY: '8BITMIME' })
    assert.deepEqual(got.notes, { spf: 'pass' })
    assert.deepEqual(got.dsn, { ret: 'HDRS' })
    assert.equal(got.origin.remoteIp, '192.0.2.1')
    assert.equal(got.size, 14)
    assert.equal(await readBody(await again.body(one.id)), 'X: 1\r\n\r\nbody\r\n')
    const [bounce] = await again.enqueue(request({ rcpts: ['postmaster@one.example'], from: '' }))
    const back = (await (await q.restart(opts)).get((bounce as QueueItem).id)) as QueueItem
    assert.equal(back.mailFrom.isNull(), true)
    assert.equal(back.mailFrom.format(), '<>')
  })

  t('enqueue publishes haraka:queue:queued once durable, with the Message-ID', async ({ store }) => {
    const seen: QueueChannels['haraka:queue:queued'][] = []
    const onQueued = (m: unknown) => void seen.push(m as QueueChannels['haraka:queue:queued'])
    diagnostics_channel.subscribe('haraka:queue:queued', onQueued)
    try {
      const body = `Subject: s\r\nMessage-ID:\r\n <a.1@example.org>\r\n\r\nMessage-ID: <not@body>\r\n`
      const items = await store.enqueue(request({ rcpts: ['a@one.example', 'b@two.example'], body }))
      assert.equal(seen.length, 1)
      assert.deepEqual(
        seen[0]?.items.map((i) => i.id),
        items.map((i) => i.id),
      )
      assert.equal(seen[0]?.messageId, '<a.1@example.org>')
      assert.equal(await readBody(await store.body((items[0] as QueueItem).id)), body)
      await store.enqueue(request({ rcpts: ['c@one.example'] }))
      assert.equal(seen[1]?.messageId, null)
    } finally {
      diagnostics_channel.unsubscribe('haraka:queue:queued', onQueued)
    }
  })

  t(
    'holdUntil: not leased before it, remove() before it cancels, and it survives a restart',
    async ({ q, store, clock, opts }) => {
      const at = clock.now() + 60_000
      const [held] = await store.enqueue({ ...request({ rcpts: ['a@hold.example'] }), holdUntil: at })
      const [other] = await store.enqueue({ ...request({ rcpts: ['b@hold.example'] }), holdUntil: at })
      assert.equal(held?.holdUntil, at)
      assert.equal(held?.nextAttemptAt, at)
      assert.deepEqual(await store.lease(remote('hold.example'), 10, 60_000), [])
      assert.equal(await store.remove((other as QueueItem).id), true)
      const again = await q.restart(opts)
      assert.equal((await again.get((held as QueueItem).id))?.holdUntil, at)
      assert.equal(await again.get((other as QueueItem).id), null)
      clock.advance(60_001)
      const leased = await again.lease(remote('hold.example'), 10, 60_000)
      assert.deepEqual(
        leased.map((l) => l.item.id),
        [(held as QueueItem).id],
      )
    },
  )

  t('enqueue with no recipients, and an aborted enqueue, store nothing', async ({ store }) => {
    assert.deepEqual(await store.enqueue(request({ rcpts: [] })), [])
    const ac = new AbortController()
    ac.abort(new Error('client gone'))
    await assert.rejects(store.enqueue(request({ rcpts: ['a@x.example'] }), ac.signal), /client gone/)
    const big = new Uint8Array(512 * 1024).fill(65)
    const late = new AbortController()
    const req = request({ rcpts: ['a@x.example'], body: big })
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (++pulls === 2) late.abort(new Error('mid-body'))
          c.enqueue(big.subarray(0, 1024))
        },
      },
      { highWaterMark: 0 },
    )
    await assert.rejects(store.enqueue({ ...req, body: stream }, late.signal), /mid-body/)
    assert.equal((await store.stats()).items, 0)
  })

  t('enqueueMany queues each request as enqueue does, all durable when it resolves', async ({ q, store, opts }) => {
    const seen: QueueChannels['haraka:queue:queued'][] = []
    const onQueued = (m: unknown) => void seen.push(m as QueueChannels['haraka:queue:queued'])
    diagnostics_channel.subscribe('haraka:queue:queued', onQueued)
    let batch: readonly (readonly QueueItem[])[]
    try {
      batch = await store.enqueueMany([
        request({ rcpts: ['a@one.example', 'b@two.example'], body: 'Message-ID: <1@x>\r\n\r\nfirst\r\n' }),
        request({ rcpts: [] }),
        request({ rcpts: ['c@one.example'], body: '' }),
        request({ rcpts: ['d@one.example'], body: 'X: 3\r\n\r\nthird\r\n' }),
      ])
    } finally {
      diagnostics_channel.unsubscribe('haraka:queue:queued', onQueued)
    }
    assert.deepEqual(
      batch.map((items) => items.map((i) => i.rcpts.map((r) => r.address.address))),
      [[['a@one.example'], ['b@two.example']], [], [['c@one.example']], [['d@one.example']]],
    )
    assert.deepEqual(
      seen.map((s) => [s.items.length, s.messageId]),
      [
        [2, '<1@x>'],
        [1, null],
        [1, null],
      ],
    )
    const [[a, b], , [c], [d]] = batch as [QueueItem[], QueueItem[], [QueueItem], [QueueItem]]
    assert.deepEqual(
      [a, b, c, d].map((i) => i?.size),
      [28, 28, 0, 15],
    )
    const again = await q.restart(opts)
    for (const [item, text] of [
      [a, 'Message-ID: <1@x>\r\n\r\nfirst\r\n'],
      [b, 'Message-ID: <1@x>\r\n\r\nfirst\r\n'],
      [c, ''],
      [d, 'X: 3\r\n\r\nthird\r\n'],
    ] as const)
      assert.equal(await readBody(await again.body((item as QueueItem).id)), text)
    for (const domain of ['one.example', 'two.example'])
      for (const l of await again.lease(remote(domain), 10, 60_000))
        await again.complete(l, l.item.rcpts.map(delivered))
    assert.equal((await again.stats()).items, 0)
  })

  t('enqueueMany queues none of the requests when one fails', async ({ store }) => {
    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.error(new Error('body lost'))
      },
    })
    await assert.rejects(
      store.enqueueMany([
        request({ rcpts: ['a@x.example'] }),
        { ...request({ rcpts: ['b@x.example'] }), body: broken },
      ]),
      /body lost/,
    )
    assert.equal((await store.stats()).items, 0)
    assert.deepEqual(await store.lease(remote('x.example'), 10, 60_000), [])
  })

  t('ready() and onReady() announce ready destinations; deferred items wake on time', async ({ store, clock }) => {
    const woke: string[] = []
    const off = store.onReady((d) => woke.push(d.domain))
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    assert.deepEqual(woke, ['x.example'])
    const ready = await store.ready()
    assert.equal(ready.length, 1)
    assert.equal(ready[0]?.count, 1)
    assert.deepEqual(ready[0]?.destination, remote('x.example'))
    const [lease] = await store.lease(remote('x.example'), 10, 60_000)
    assert.deepEqual(await store.ready(), [])
    const until = clock.now() + 500
    await store.defer(lease as never, until, (item as QueueItem).rcpts.map(deferred))
    const later = await store.ready()
    // a loaded machine can spend the 500 ms before the read: then the item is due, and a store may give the read's
    // time for it
    if (later[0]?.count === 0) assert.equal(later[0]?.nextAt, until)
    else assert.ok(clock.now() >= until && (later[0]?.nextAt as number) >= until, 'due before its time')
    await waitFor(() => woke.length > 1, 'the wake-up of the deferred item')
    assert.deepEqual(woke, ['x.example', 'x.example'])
    assert.equal((await store.ready())[0]?.count, 1)
    off()
    await store.enqueue(request({ rcpts: ['b@x.example'] }))
    assert.equal(woke.length, 2)
  })

  t('lease order: priority first, then age', async ({ store, clock }) => {
    const low = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    const mono = clock.monotonic()
    clock.advance(5)
    assert.ok(clock.monotonic() - mono >= 5)
    const high = await store.enqueue(request({ rcpts: ['b@x.example'], priority: 5 }))
    clock.advance(5)
    const low2 = await store.enqueue(request({ rcpts: ['c@x.example'] }))
    const leases = await store.lease(remote('x.example'), 10, 60_000)
    assert.deepEqual(
      leases.map((l) => l.item.id),
      [high[0]?.id, low[0]?.id, low2[0]?.id],
    )
    assert.deepEqual(await store.lease(remote('y.example'), 10, 60_000), [])
  })

  t('one holder: a leased item goes to no other lease, also from a peer store', async ({ q, store, opts }) => {
    const peer = await q.peer(opts)
    try {
      await Promise.all(Array.from({ length: 20 }, (_, i) => store.enqueue(request({ rcpts: [`r${i}@x.example`] }))))
      const [a, b] = await Promise.all([
        store.lease(remote('x.example'), 15, 60_000),
        peer.lease(remote('x.example'), 15, 60_000),
      ])
      // The store that enqueued knows every item; those the peer holds are refused to it.
      const rest = await store.lease(remote('x.example'), 20, 60_000)
      const ids = [...a, ...b, ...rest].map((l) => l.item.id)
      assert.equal(ids.length, 20)
      assert.equal(new Set(ids).size, 20)
      await store.release([...a, ...rest][0] as Lease)
      assert.equal((await store.lease(remote('x.example'), 5, 60_000)).length, 1)
    } finally {
      await peer.close()
    }
  })

  t('keeps the bounce category of each outcome with its recipient', async ({ store, clock }) => {
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example', 'b@x.example', 'c@x.example'] }))
    const id = (item as QueueItem).id
    const [lease] = await store.lease(remote('x.example'), 1, 60_000)
    const [a, b, c] = (lease as { item: QueueItem }).item.rcpts as QueueRecipient[]
    await store.defer(lease as never, clock.now(), [
      { ...bounced(a as QueueRecipient), category: 'invalid_recipient' },
      { ...deferred(b as QueueRecipient), category: 'rate_limit' },
      deferred(c as QueueRecipient),
    ])
    const after = (await store.get(id)) as QueueItem
    assert.deepEqual(
      after.rcpts.map((r) => r.category),
      ['invalid_recipient', 'rate_limit', undefined],
    )
  })

  t('release keeps the attempt count and fires no event', async ({ store, log }) => {
    await store.enqueue(request({ rcpts: ['a@x.example'] }))
    const [lease] = await store.lease(remote('x.example'), 1, 60_000)
    await store.release(lease as never)
    await assert.rejects(store.release(lease as never), { code: 'QUEUE_LEASE_LOST' })
    const [again] = await store.lease(remote('x.example'), 1, 60_000)
    assert.equal(again?.item.attempts, 0)
    assert.equal(log.events.length, 0)
  })

  t('complete: all delivered removes the item; one delivered event per attempt', async ({ store, log }) => {
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example', 'b@x.example'] }))
    const [lease] = await store.lease(remote('x.example'), 1, 60_000)
    const l = lease as never as { item: QueueItem }
    await store.complete(lease as never, l.item.rcpts.map(delivered))
    const id = (item as QueueItem).id
    assert.equal(await store.get(id), null)
    assert.deepEqual(
      log.of(id).map((e) => [e.event, e.attempt, rcptsOf(e).length]),
      [['delivered', 1, 2]],
    )
    await assert.rejects(store.complete(lease as never, []), { code: 'QUEUE_LEASE_LOST' })
    await assert.rejects(store.body(id), { code: 'QUEUE_NOT_FOUND' })
  })

  t(
    'partial delivery reports each recipient once; done recipients are never attempted again',
    async ({ store, log, clock }) => {
      const [item] = await store.enqueue(
        request({ rcpts: ['a@x.example', 'b@x.example', 'c@x.example', 'd@x.example'] }),
      )
      const id = (item as QueueItem).id
      const [l1] = await store.lease(remote('x.example'), 1, 60_000)
      const [a, b, c] = (l1 as { item: QueueItem }).item.rcpts as QueueRecipient[]
      // d is omitted: it must end as deferred.
      await store.defer(l1 as never, clock.now(), [
        delivered(a as QueueRecipient),
        bounced(b as QueueRecipient),
        deferred(c as QueueRecipient),
      ])
      assert.deepEqual([...(log.outcomes(id).get(1) as Map<string, string>).entries()].sort(), [
        ['a@x.example', 'delivered'],
        ['b@x.example', 'bounce'],
        ['c@x.example', 'deferred'],
        ['d@x.example', 'deferred'],
      ])
      const bounce = log.of(id).find((e) => e.event === 'bounce')
      assert.equal(bounce?.event === 'bounce' && bounce.error.code, 550)
      const after = (await store.get(id)) as QueueItem
      assert.equal(after.attempts, 1)
      assert.deepEqual(
        after.rcpts.map((r) => [r.status, r.attempts, r.lastReply?.code]),
        [
          ['delivered', 1, 250],
          ['bounced', 1, 550],
          ['deferred', 1, 451],
          ['deferred', 1, undefined],
        ],
      )
      const [l2] = await store.lease(remote('x.example'), 1, 60_000)
      assert.equal(l2?.item.attempts, 1)
      // Outcomes for recipients this attempt does not cover are ignored.
      await store.complete(l2 as never, [
        delivered(a as QueueRecipient),
        delivered(c as QueueRecipient),
        delivered(after.rcpts[3] as QueueRecipient),
      ])
      assert.deepEqual([...(log.outcomes(id).get(2) as Map<string, string>).entries()].sort(), [
        ['c@x.example', 'delivered'],
        ['d@x.example', 'delivered'],
      ])
      assert.equal(await store.get(id), null)
    },
  )

  t('every call takes a signal; DSN fields and replies are recorded', async ({ store, log, clock }) => {
    const signal = new AbortController().signal
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example', 'b@x.example'] }), signal)
    const id = (item as QueueItem).id
    assert.equal((await store.ready(signal)).length, 1)
    const [l] = await store.lease(remote('x.example'), 1, 60_000, signal)
    const [a, b] = (l as { item: QueueItem }).item.rcpts as [QueueRecipient, QueueRecipient]
    const dsn = { action: 'delayed', status: '4.4.1' } as const
    await store.defer(
      l as never,
      clock.now() + 60_000,
      [
        { ...a, status: 'delivered' },
        { ...deferred(b), dsn },
      ],
      signal,
    )
    const delivered = log.of(id).find((e) => e.event === 'delivered')
    assert.equal(delivered?.event === 'delivered' && delivered.report.response.code, 250)
    assert.deepEqual(((await store.get(id, signal)) as QueueItem).rcpts[1]?.dsn, dsn)
    assert.equal(await store.retryNow({}, signal), 1)
    assert.equal((await store.list({}, { limit: 1 }, signal)).items.length, 1)
    assert.equal((await store.stats(signal)).items, 1)
    assert.equal(await readBody(await store.body(id, signal)), 'Subject: test\r\n\r\nhello\r\n')
    const [l2] = await store.lease(remote('x.example'), 1, 60_000, signal)
    // A bounce without a reply still reports one bounce event.
    await store.complete(
      l2 as never,
      [{ address: b.address, params: b.params, status: 'bounced', attempts: 1 }],
      signal,
    )
    const bounce = log.of(id).find((e) => e.event === 'bounce')
    assert.equal(bounce?.event === 'bounce' && bounce.error.code, 550)
    await store.enqueue(request({ rcpts: ['c@x.example'] }))
    assert.equal(await store.remove((await store.list({}, { limit: 1 })).items[0]?.id as QueueId, signal), true)
  })

  t('complete with recipients left keeps the item ready', async ({ store, log }) => {
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example', 'b@x.example'] }))
    const [l1] = await store.lease(remote('x.example'), 1, 60_000)
    await store.complete(l1 as never, [delivered((item as QueueItem).rcpts[0] as QueueRecipient)])
    const [l2] = await store.lease(remote('x.example'), 1, 60_000)
    assert.deepEqual(
      l2?.item.rcpts.map((r) => r.status),
      ['delivered', 'deferred'],
    )
    assert.deepEqual(
      log.of((item as QueueItem).id).map((e) => e.event),
      ['delivered', 'deferred'],
    )
  })

  t('a DELAY (every recipient back as pending) is one delayed event and no attempt', async ({ store, log, clock }) => {
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example', 'b@x.example'] }))
    const id = (item as QueueItem).id
    const [l1] = await store.lease(remote('x.example'), 1, 60_000)
    const at = clock.now() + 60_000
    await store.defer(l1 as never, at, (l1 as { item: QueueItem }).item.rcpts)
    const events = log.of(id)
    assert.equal(events.length, 1)
    assert.equal(events[0]?.event, 'delayed')
    assert.equal(rcptsOf(events[0] as AttemptEnd).length, 2)
    const after = (await store.get(id)) as QueueItem
    assert.equal(after.attempts, 0)
    assert.equal(after.nextAttemptAt, at)
    assert.deepEqual(await store.lease(remote('x.example'), 1, 60_000), [])
  })

  t('an expired lease ends as one deferred before the item is leased again', async ({ store, log, clock }) => {
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example', 'b@x.example'] }))
    const id = (item as QueueItem).id
    const [l1] = await store.lease(remote('x.example'), 1, 1000)
    assert.deepEqual(await store.lease(remote('x.example'), 1, 1000), [])
    clock.advance(1001)
    const [l2] = await store.lease(remote('x.example'), 1, 1000)
    assert.equal(l2?.item.attempts, 1)
    const events = log.of(id)
    assert.deepEqual(
      events.map((e) => [e.event, e.attempt, rcptsOf(e).length]),
      [['deferred', 1, 2]],
    )
    await assert.rejects(store.complete(l1 as never, (item as QueueItem).rcpts.map(delivered)), {
      code: 'QUEUE_LEASE_LOST',
    })
    await store.complete(l2 as never, (item as QueueItem).rcpts.map(delivered))
    assert.deepEqual(
      log.of(id).map((e) => [e.event, e.attempt]),
      [
        ['deferred', 1],
        ['delivered', 2],
      ],
    )
  })

  t(
    'an expired lease found after a restart ends as one deferred, fired by the new store',
    async ({ q, store, clock, opts, log }) => {
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      // a lease only advance() ends: the wall clock runs on through the restart (a file store's watch start can take 1 s)
      await store.lease(remote('x.example'), 1, 60_000)
      const again = await q.restart(opts)
      assert.equal((await again.list({ state: 'leased' }, { limit: 10 })).items.length, 1)
      clock.advance(60_001)
      const ready = await again.ready()
      assert.equal(ready[0]?.count, 1)
      await again.ready()
      const [l2] = await again.lease(remote('x.example'), 1, 1000)
      assert.equal(l2?.item.attempts, 1)
      assert.deepEqual(
        log.of((item as QueueItem).id).map((e) => [e.event, e.attempt]),
        [['deferred', 1]],
      )
    },
  )

  t('the store wakes itself when a lease expires', async ({ store, log }) => {
    const woke: string[] = []
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    store.onReady((d) => woke.push(d.domain))
    await store.lease(remote('x.example'), 1, 40)
    await waitFor(() => woke.length > 0, 'the wake-up of the expired lease')
    assert.deepEqual(woke, ['x.example'])
    assert.deepEqual(
      log.of((item as QueueItem).id).map((e) => e.event),
      ['deferred'],
    )
  })

  t('admin: get, list with filters and paging, stats', async ({ store, clock }) => {
    const a = await store.enqueue(request({ rcpts: ['a@x.example'], from: 'Alice@example.org' }))
    clock.advance(10)
    const b = await store.enqueue(request({ rcpts: ['b@y.example', 'c@y.example'] }))
    clock.advance(10)
    await store.enqueue(
      request({
        rcpts: [
          {
            address: 'd@shard1',
            destination: {
              class: 'local',
              domain: 'shard1',
              transport: 'lmtp',
              relay: { host: '127.0.0.1', port: 24 },
            },
          },
        ],
      }),
    )
    assert.equal(await store.get('nope' as QueueId), null)
    const all = await store.list({}, { limit: 2 })
    assert.equal(all.items.length, 2)
    assert.equal(all.items[0]?.id, a[0]?.id)
    const rest = await store.list({}, { limit: 2, cursor: all.cursor as string })
    assert.equal(rest.items.length, 1)
    assert.equal(rest.cursor, null)
    assert.deepEqual(
      (await store.list({ domain: 'Y.example' }, { limit: 10 })).items.map((i) => i.id),
      [b[0]?.id],
    )
    assert.equal((await store.list({ class: 'local' }, { limit: 10 })).items.length, 1)
    assert.equal((await store.list({ from: 'alice' }, { limit: 10 })).items.length, 1)
    assert.equal((await store.list({ rcpt: 'C@Y' }, { limit: 10 })).items.length, 1)
    assert.equal((await store.list({ tenant: 't1' as never }, { limit: 10 })).items.length, 0)
    assert.equal((await store.list({ olderThan: b[0]?.queuedAt as number }, { limit: 10 })).items.length, 1)
    assert.equal((await store.list({ state: 'ready' }, { limit: 10 })).items.length, 3)
    const stats = await store.stats()
    assert.equal(stats.items, 3)
    assert.deepEqual([...stats.byClass].sort(), [
      ['local', 1],
      ['remote', 2],
    ])
    assert.ok(stats.bytes > 0)
    assert.equal(stats.oldest, a[0]?.queuedAt)
  })

  t('admin: retryNow makes deferred items ready', async ({ store, clock }) => {
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    const [l] = await store.lease(remote('x.example'), 1, 60_000)
    await store.defer(l as never, clock.now() + 3_600_000, (item as QueueItem).rcpts.map(deferred))
    assert.equal((await store.list({ state: 'deferred' }, { limit: 10 })).items.length, 1)
    assert.equal(await store.retryNow({ domain: 'other.example' }), 0)
    assert.equal(await store.retryNow({ domain: 'x.example' }), 1)
    assert.equal((await store.lease(remote('x.example'), 1, 60_000)).length, 1)
  })

  t('admin: remove, also of a leased item (its attempt ends as deferred)', async ({ store, log }) => {
    const [a] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    const [b] = await store.enqueue(request({ rcpts: ['b@y.example'] }))
    assert.equal(await store.remove((a as QueueItem).id), true)
    assert.equal(await store.remove((a as QueueItem).id), false)
    const [l] = await store.lease(remote('y.example'), 1, 60_000)
    assert.equal(await store.remove((b as QueueItem).id), true)
    assert.deepEqual(
      log.of((b as QueueItem).id).map((e) => [e.event, e.attempt]),
      [['deferred', 1]],
    )
    await assert.rejects(store.complete(l as never, []), { code: 'QUEUE_LEASE_LOST' })
    assert.equal((await store.stats()).items, 0)
  })

  t('admin: suspend a destination, then resume it', async ({ q, store, clock, opts }) => {
    await store.enqueue(request({ rcpts: ['a@x.example'] }))
    await store.enqueue(request({ rcpts: ['b@y.example'] }))
    await store.suspend({ class: 'remote', domain: 'X.example' }, null)
    assert.deepEqual(await store.lease(remote('x.example'), 1, 60_000), [])
    assert.deepEqual(
      (await store.ready()).map((r) => r.destination.domain),
      ['y.example'],
    )
    const peer = await q.peer(opts)
    try {
      assert.deepEqual(await peer.lease(remote('x.example'), 1, 60_000), [])
    } finally {
      await peer.close()
    }
    const woke: string[] = []
    store.onReady((d) => woke.push(d.domain))
    await store.suspend({ class: 'remote', domain: 'x.example' }, clock.now() + 60_000)
    const row = (await store.ready()).find((r) => r.destination.domain === 'x.example')
    assert.equal(row?.count, 0)
    assert.ok((row?.nextAt as number) >= clock.now() + 59_000)
    await store.suspend({ class: 'remote', domain: 'x.example' }, clock.now())
    assert.deepEqual(woke, ['x.example'])
    assert.equal((await store.lease(remote('x.example'), 1, 60_000)).length, 1)
  })

  t(
    'campaign and pool: each tenant, campaign and pool of a domain is a queue of its own',
    async ({ q, store, opts }) => {
      const [plain] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      const [promo] = await store.enqueue(
        request({ rcpts: ['b@x.example'], tenant: 't1', campaign: 'promo', pool: 'bulk' }),
      )
      const [other] = await store.enqueue(request({ rcpts: ['c@X.example'], tenant: 't2', campaign: 'promo' }))
      const promoDest = { ...remote('x.example'), tenant: 't1', campaign: 'promo', pool: 'bulk' } as Destination
      assert.deepEqual((promo as QueueItem).destination, promoDest)
      const again = await q.restart(opts)
      assert.deepEqual(((await again.get((promo as QueueItem).id)) as QueueItem).destination, promoDest)
      assert.deepEqual(((await again.get((other as QueueItem).id)) as QueueItem).destination, {
        ...remote('x.example'),
        tenant: 't2',
        campaign: 'promo',
      })
      const rows = await again.ready()
      assert.equal(rows.length, 3)
      assert.ok(rows.every((r) => r.count === 1))
      const ids = async (f: QueueFilter) => (await again.list(f, { limit: 10 })).items.map((i) => i.id).sort()
      assert.deepEqual(await ids({ campaign: 'promo' }), [(promo as QueueItem).id, (other as QueueItem).id].sort())
      assert.deepEqual(await ids({ campaign: 'promo', tenant: 't1' as never }), [(promo as QueueItem).id])
      assert.deepEqual(await ids({ pool: 'bulk' }), [(promo as QueueItem).id])
      assert.deepEqual(await ids({ pool: 'bulk', domain: 'y.example' }), [])
      const [l] = await again.lease(promoDest, 10, 60_000)
      assert.equal(l?.item.id, (promo as QueueItem).id)
      assert.deepEqual(
        (await again.lease(remote('x.example'), 10, 60_000)).map((x) => x.item.id),
        [(plain as QueueItem).id],
      )
    },
  )

  t('admin: rebind moves queued items to another pool; leased ones stay', async ({ store }) => {
    const [a] = await store.enqueue(request({ rcpts: ['a@x.example'], campaign: 'promo', pool: 'bulk' }))
    const [b] = await store.enqueue(request({ rcpts: ['b@x.example'], campaign: 'promo', pool: 'bulk' }))
    const [c] = await store.enqueue(request({ rcpts: ['c@x.example'], campaign: 'other', pool: 'bulk' }))
    const bulk = { ...remote('x.example'), campaign: 'promo', pool: 'bulk' }
    const [l] = await store.lease(bulk, 1, 60_000)
    const leased = l?.item.id
    const woke: string[] = []
    store.onReady((d) => woke.push(d.pool ?? '-'))
    assert.equal(await store.rebind({ campaign: 'promo' }, 'warm'), 1)
    const moved = (await store.get(
      leased === (a as QueueItem).id ? (b as QueueItem).id : (a as QueueItem).id,
    )) as QueueItem
    assert.equal(moved.destination.pool, 'warm')
    assert.equal(moved.destination.campaign, 'promo')
    assert.equal(((await store.get(leased as QueueId)) as QueueItem).destination.pool, 'bulk')
    assert.equal(((await store.get((c as QueueItem).id)) as QueueItem).destination.pool, 'bulk')
    assert.ok(woke.includes('warm'))
    assert.deepEqual(
      (await store.lease({ ...bulk, pool: 'warm' }, 10, 60_000)).map((x) => x.item.id),
      [moved.id],
    )
    assert.equal(await store.rebind({ pool: 'warm' }, 'warm'), 0)
    assert.equal(await store.rebind({ campaign: 'other' }, null), 1)
    assert.equal(((await store.get((c as QueueItem).id)) as QueueItem).destination.pool, undefined)
  })

  t('admin: bounceMatching marks matching items bounced with the reason, due now', async ({ store, clock }) => {
    const [a] = await store.enqueue(request({ rcpts: ['a@x.example'], campaign: 'promo' }))
    const [b] = await store.enqueue(request({ rcpts: ['b@y.example'], campaign: 'promo' }))
    const [keep] = await store.enqueue(request({ rcpts: ['k@x.example'] }))
    const [l] = await store.lease({ ...remote('y.example'), campaign: 'promo' }, 1, 60_000)
    await store.defer(l as Lease, clock.now() + 3_600_000, (b as QueueItem).rcpts.map(deferred))
    await assert.rejects(store.bounceMatching({ campaign: 'promo' }, 'cancelled\r\nX-Injected: 1'), RangeError)
    await assert.rejects(store.bounceMatching({ campaign: 'promo' }, ''), RangeError)
    assert.equal(await store.bounceMatching({ campaign: 'promo' }, 'campaign cancelled'), 2)
    for (const item of [a, b]) {
      const got = (await store.get((item as QueueItem).id)) as QueueItem
      assert.equal(got.destination.bounce, 'campaign cancelled')
      assert.equal(got.destination.campaign, 'promo')
      assert.ok(got.nextAttemptAt <= clock.now())
    }
    const bounced = { ...remote('y.example'), campaign: 'promo', bounce: 'campaign cancelled' }
    assert.equal((await store.lease(bounced, 10, 60_000)).length, 1)
    assert.equal(((await store.get((keep as QueueItem).id)) as QueueItem).destination.bounce, undefined)
  })

  t('admin: summary groups by domain, tenant, campaign and pool, a page at a time', async ({ store, clock }) => {
    const t0 = clock.now()
    await store.enqueue(
      request({ rcpts: ['a@x.example', 'b@y.example'], tenant: 't1', campaign: 'promo', pool: 'bulk' }),
    )
    clock.advance(1000)
    await store.enqueue(request({ rcpts: ['c@x.example'], tenant: 't1', campaign: 'news' }))
    const [later] = await store.enqueue(request({ rcpts: ['d@y.example'], tenant: 't2', campaign: 'promo' }))
    const [stuck] = await store.enqueue(request({ rcpts: ['e@z.example'] }))
    const [l] = await store.lease({ ...remote('y.example'), tenant: 't2', campaign: 'promo' } as Destination, 1, 60_000)
    assert.equal(l?.item.id, (later as QueueItem).id)
    const retry = clock.now() + 3_600_000
    await store.defer(l as Lease, retry, (later as QueueItem).rcpts.map(deferred))
    const [x] = await store.lease({ ...remote('x.example'), tenant: 't1', campaign: 'news' } as Destination, 1, 60_000)
    assert.ok(x)
    await store.quarantine((stuck as QueueItem).id, 'crashed')
    const counts = (g: QueueGroup) => [g.key, g.ready, g.deferred, g.leased, g.quarantined]
    const page = await store.summary('domain', {}, { limit: 10 })
    assert.deepEqual(page.groups.map(counts), [
      ['x.example', 1, 0, 1, 0],
      ['y.example', 1, 1, 0, 0],
      ['z.example', 0, 0, 0, 1],
    ])
    assert.equal(page.cursor, null)
    const y = page.groups[1] as QueueGroup
    assert.ok(y.oldest >= t0 && y.oldest < t0 + 1000, 'the oldest is the first enqueue')
    assert.ok(Math.abs((y.nextAttempt as number) - retry) < 1000)
    assert.equal(page.groups[0]?.nextAttempt, null)
    assert.deepEqual(
      (await store.summary('tenant', {}, { limit: 10 })).groups.map((g) => [
        g.key,
        g.ready + g.deferred + g.leased + g.quarantined,
      ]),
      [
        [null, 1],
        ['t1', 3],
        ['t2', 1],
      ],
    )
    assert.deepEqual(
      (await store.summary('campaign', { tenant: 't1' as never }, { limit: 10 })).groups.map((g) => g.key),
      ['news', 'promo'],
    )
    assert.deepEqual((await store.summary('pool', { domain: 'X.example' }, { limit: 10 })).groups.map(counts), [
      [null, 0, 0, 1, 0],
      ['bulk', 1, 0, 0, 0],
    ])
    assert.deepEqual((await store.summary('domain', { class: 'local' }, { limit: 10 })).groups, [])
    assert.deepEqual((await store.summary('pool', { campaign: 'promo', pool: 'bulk' }, { limit: 10 })).groups.length, 1)
    const keys: (string | null)[] = []
    let cursor: string | undefined
    for (let n = 0; n < 5; n++) {
      const p = await store.summary('tenant', {}, { limit: 1, ...(cursor === undefined ? {} : { cursor }) })
      keys.push(...p.groups.map((g) => g.key))
      if (p.cursor === null) break
      cursor = p.cursor
    }
    assert.deepEqual(keys, [null, 't1', 't2'], 'pages after a null key and after a named one')
    await assert.rejects(store.summary('domain', {}, { limit: 1, cursor: 'garbage' }), RangeError)
  })

  t('admin: failure categories by group, and a category filter for retry and bounce', async ({ store, clock }) => {
    const [a] = await store.enqueue(request({ rcpts: ['a@x.example', 'b@x.example'], campaign: 'promo' }))
    const [b] = await store.enqueue(request({ rcpts: ['c@y.example'], campaign: 'promo' }))
    const [c] = await store.enqueue(request({ rcpts: ['d@y.example'] }))
    const fail = async (item: QueueItem, category: BounceCategory) => {
      const [l] = await store.lease(item.destination, 1, 60_000)
      await store.defer(
        l as Lease,
        clock.now() + 3_600_000,
        item.rcpts.map((r) => ({ ...deferred(r), category })),
      )
    }
    await fail(a as QueueItem, 'rate_limit')
    await fail(b as QueueItem, 'reputation')
    await fail(c as QueueItem, 'rate_limit')
    const page = await store.summary('campaign', {}, { limit: 10, categories: true })
    assert.deepEqual(
      page.groups.map((g) => [g.key, g.categories]),
      [
        [null, { rate_limit: 1 }],
        ['promo', { rate_limit: 2, reputation: 1 }],
      ],
      'deferred recipients per category',
    )
    assert.equal((await store.summary('campaign', {}, { limit: 10 })).groups[0]?.categories, undefined)
    assert.deepEqual(
      (await store.summary('domain', { campaign: 'promo' }, { limit: 1, categories: true })).groups.map((g) => [
        g.key,
        g.categories,
      ]),
      [['x.example', { rate_limit: 2 }]],
    )
    assert.equal(await store.retryNow({ category: 'reputation' }), 1)
    assert.equal(((await store.get((b as QueueItem).id)) as QueueItem).nextAttemptAt <= clock.now(), true)
    assert.equal(await store.bounceMatching({ category: 'rate_limit', campaign: 'promo' }, 'rate limited'), 1)
    assert.equal(((await store.get((a as QueueItem).id)) as QueueItem).destination.bounce, 'rate limited')
    assert.equal(((await store.get((c as QueueItem).id)) as QueueItem).destination.bounce, undefined)
  })

  t('admin: suspend a campaign or a pool, then resume it', async ({ store, clock }) => {
    await store.enqueue(request({ rcpts: ['a@x.example'], tenant: 't1', campaign: 'promo' }))
    await store.enqueue(request({ rcpts: ['b@x.example'], tenant: 't2', campaign: 'promo' }))
    await store.enqueue(request({ rcpts: ['c@x.example'], pool: 'bulk' }))
    await store.enqueue(request({ rcpts: ['d@x.example'] }))
    const t1 = { ...remote('x.example'), tenant: 't1', campaign: 'promo' } as Destination
    const t2 = { ...remote('x.example'), tenant: 't2', campaign: 'promo' } as Destination
    const bulk = { ...remote('x.example'), pool: 'bulk' }
    await store.suspend({ tenant: 't1' as never, campaign: 'promo' }, null)
    const until = clock.now() + 60_000
    await store.suspend({ pool: 'bulk' }, until)
    await store.suspend({ class: 'remote', domain: 'y.example' }, null)
    assert.deepEqual(await store.suspension({ tenant: 't1' as never, campaign: 'promo' }), { until: null })
    assert.deepEqual(await store.suspension({ pool: 'bulk' }), { until })
    assert.deepEqual(await store.suspension({ class: 'remote', domain: 'Y.example' }), { until: null })
    assert.equal(await store.suspension({ tenant: 't2' as never, campaign: 'promo' }), null)
    assert.equal(await store.suspension({ class: 'remote', domain: 'x.example' }), null)
    assert.deepEqual(await store.lease(t1, 1, 60_000), [])
    assert.deepEqual(await store.lease(bulk, 1, 60_000), [])
    const rows = await store.ready()
    assert.equal(
      rows.find((r) => r.destination.tenant === 't1'),
      undefined,
    )
    const held = rows.find((r) => r.destination.pool === 'bulk')
    assert.equal(held?.count, 0)
    assert.ok((held?.nextAt as number) >= clock.now() + 59_000)
    assert.equal(rows.filter((r) => r.count === 1).length, 2)
    const woke: string[] = []
    store.onReady((d) => woke.push(d.tenant ?? d.pool ?? '-'))
    await store.suspend({ tenant: 't1' as never, campaign: 'promo' }, clock.now())
    assert.deepEqual(woke, ['t1'])
    assert.equal(await store.suspension({ tenant: 't1' as never, campaign: 'promo' }), null)
    clock.advance(61_000)
    assert.equal(await store.suspension({ pool: 'bulk' }), null)
    assert.equal((await store.ready()).find((r) => r.destination.pool === 'bulk')?.count, 1)
    for (const d of [t1, t2, bulk, remote('x.example')]) assert.equal((await store.lease(d, 1, 60_000)).length, 1)
  })

  t('admin: quarantine takes an item out of delivery until retried', async ({ store, log }) => {
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    const id = (item as QueueItem).id
    await store.lease(remote('x.example'), 1, 60_000)
    await store.quarantine(id, 'crashed 3 times')
    await store.quarantine(id, 'again')
    assert.deepEqual(
      log.of(id).map((e) => e.event),
      ['deferred'],
    )
    const q1 = (await store.get(id)) as QueueItem
    assert.equal(q1.quarantined?.reason, 'crashed 3 times')
    assert.deepEqual(await store.lease(remote('x.example'), 1, 60_000), [])
    assert.deepEqual(await store.ready(), [])
    assert.equal((await store.list({ state: 'quarantined' }, { limit: 10 })).items.length, 1)
    assert.equal(await store.retryNow({}), 0)
    assert.equal(await store.retryNow({ state: 'quarantined' }), 1)
    const [l] = await store.lease(remote('x.example'), 1, 60_000)
    assert.equal(l?.item.quarantined, undefined)
    await assert.rejects(store.quarantine('nope' as QueueId, 'x'), { code: 'QUEUE_NOT_FOUND' })
  })

  t('admin: releasing a quarantined item by id leaves the others quarantined', async ({ store }) => {
    const ids: QueueId[] = []
    for (const rcpt of ['a@x.example', 'b@x.example']) {
      const [item] = await store.enqueue(request({ rcpts: [rcpt] }))
      ids.push((item as QueueItem).id)
      await store.quarantine((item as QueueItem).id, 'held')
    }
    const [first, second] = ids as [QueueId, QueueId]
    assert.equal(await store.retryNow({ id: 'nope' as QueueId, state: 'quarantined' }), 0)
    assert.equal(await store.retryNow({ id: first, state: 'quarantined' }), 1)
    assert.equal((await store.get(first))?.quarantined, undefined)
    assert.equal((await store.get(second))?.quarantined?.reason, 'held')
    assert.equal(await store.retryNow({ id: first, state: 'quarantined' }), 0)
  })

  t('no loss, no duplicates across processes: every item is held by one process at a time', async ({ q, store }) => {
    if (!q.host) return
    const total = 60
    for (let i = 0; i < total; i++) await store.enqueue(request({ rcpts: [`r${i}@x.example`] }))
    const hosts = await spawnQueueHosts(q.host.module, q.host.ref, 3)
    try {
      const done = await Promise.all(hosts.map((h) => h.drain('x.example')))
      const ids = done.flat()
      assert.equal(ids.length, total)
      assert.equal(new Set(ids).size, total)
      await assert.rejects((hosts[0] as (typeof hosts)[number]).finish('no-such-lease', 'complete'))
      const delivered = hosts.flatMap((h) => h.events.filter((e) => e.event === 'delivered').map((e) => e.id))
      assert.equal(delivered.length, total)
      assert.equal(new Set(delivered).size, total)
    } finally {
      await Promise.all(hosts.map((h) => h.stop()))
    }
    assert.equal((await store.stats()).items, 0)
  })
}
