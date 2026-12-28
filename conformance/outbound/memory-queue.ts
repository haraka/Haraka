import { randomUUID } from 'node:crypto'
import { HarakaError, type QueueId } from 'haraka/core'
import {
  bounceDestination,
  checkBounceReason,
  deferredCategories,
  type Destination,
  groupKey,
  groupMatches,
  type EnqueueRequest,
  type Lease,
  type QueueFilter,
  type QueueItem,
  type QueueRecipient,
  type QueueState,
  type QueueStats,
  type QueueStore,
  queuedDestination,
  suspendKey,
  suspendKeysOf,
  summarize,
  type TrafficClass,
  withPool,
} from 'haraka/queue'

interface Entry {
  item: QueueItem
  readonly body: Uint8Array
  lease: { readonly token: string; readonly expiresAt: number } | null
}

const destKey = (d: Destination) =>
  `${d.class}\0${d.domain}\0${d.transport}\0${d.relay ? `${d.relay.host}:${d.relay.port}` : ''}\0${d.bounce ?? ''}\0${d.tenant ?? ''}\0${d.campaign ?? ''}\0${d.pool ?? ''}`
const live = (r: QueueRecipient) => r.status === 'pending' || r.status === 'deferred'

export interface MemoryQueue extends QueueStore {
  /** Items in the store, including leased ones. */
  readonly size: number
  /** Ids completed (all recipients final) or removed, in order. */
  readonly done: QueueId[]
}

/**
 * An in-memory `QueueStore` that keeps the store contract (one holder per item, outcomes recorded with the state,
 * an expired lease counted as one lost attempt). Nothing is durable: for tests until the FS store merges.
 */
export function memoryQueue(opts: { readonly now?: () => number } = {}): MemoryQueue {
  const now = opts.now ?? Date.now
  const items = new Map<QueueId, Entry>()
  const suspended = new Map<string, number | null>()
  const listeners = new Set<(d: Destination) => void>()
  const timers = new Set<NodeJS.Timeout>()
  const done: QueueId[] = []
  let closed = false

  const notify = (d: Destination) => {
    for (const l of listeners) l(d)
  }
  const wakeAt = (d: Destination, at: number) => {
    const t = setTimeout(
      () => {
        timers.delete(t)
        if (!closed) notify(d)
      },
      Math.max(0, at - now()),
    )
    t.unref()
    timers.add(t)
  }
  const isSuspended = (d: Destination) =>
    suspendKeysOf(d).some((k) => {
      const until = suspended.get(k)
      return until !== undefined && (until === null || until > now())
    })
  const leasable = (e: Entry, at: number) =>
    !e.item.quarantined && (e.lease === null || e.lease.expiresAt <= at) && e.item.nextAttemptAt <= at
  const held = (lease: Lease): Entry => {
    const e = items.get(lease.item.id)
    if (!e || e.lease?.token !== lease.token) {
      throw new HarakaError('QUEUE_LEASE_LOST', `lease on ${lease.item.id} lost`, { temporary: true })
    }
    return e
  }
  const matches = (item: QueueItem, f: QueueFilter, at: number, e: Entry) =>
    (f.id === undefined || item.id === f.id) &&
    (f.class === undefined || item.destination.class === f.class) &&
    (f.domain === undefined || item.destination.domain === f.domain) &&
    (f.tenant === undefined || item.tenant === f.tenant) &&
    (f.from === undefined || item.mailFrom.address === f.from) &&
    (f.rcpt === undefined || item.rcpts.some((r) => r.address.address === f.rcpt)) &&
    (f.olderThan === undefined || item.queuedAt < f.olderThan) &&
    (f.campaign === undefined || item.destination.campaign === f.campaign) &&
    (f.pool === undefined || item.destination.pool === f.pool) &&
    (f.category === undefined || deferredCategories(item.rcpts).includes(f.category)) &&
    (f.state === undefined ||
      (f.state === 'quarantined'
        ? item.quarantined !== undefined
        : f.state === 'leased'
          ? e.lease !== null && e.lease.expiresAt > at
          : f.state === 'deferred'
            ? item.attempts > 0 && item.nextAttemptAt > at
            : leasable(e, at)))

  /** Moves the matching queued items that are neither leased nor quarantined to `to(destination)`. */
  const move = (filter: QueueFilter, to: (d: Destination) => Destination, due: boolean) => {
    const at = now()
    let n = 0
    for (const e of items.values()) {
      if (e.item.quarantined || (e.lease && e.lease.expiresAt > at) || !matches(e.item, filter, at, e)) continue
      const destination = to(e.item.destination)
      if (destKey(destination) === destKey(e.item.destination) && !due) continue
      e.item = { ...e.item, destination, ...(due && { nextAttemptAt: Math.min(e.item.nextAttemptAt, at) }) }
      n++
      if (e.item.nextAttemptAt <= at) queueMicrotask(() => notify(e.item.destination))
    }
    return n
  }

  const store: MemoryQueue = {
    name: 'memory',
    done,
    get size() {
      return items.size
    },
    async enqueueMany(reqs: readonly EnqueueRequest[]) {
      const out: (readonly QueueItem[])[] = []
      for (const req of reqs) out.push(await store.enqueue(req))
      return out
    },
    async enqueue(req: EnqueueRequest) {
      const chunks: Uint8Array[] = []
      for await (const c of req.body) chunks.push(c)
      const body = Buffer.concat(chunks)
      const groups = new Map<string, { destination: Destination; rcpts: EnqueueRequest['rcpts'][number][] }>()
      for (const rcpt of req.rcpts) {
        const destination = queuedDestination(rcpt.destination, req)
        const key = destKey(destination)
        const g = groups.get(key) ?? { destination, rcpts: [] }
        g.rcpts.push(rcpt)
        groups.set(key, g)
      }
      const base = req.origin.txn ?? randomUUID().toUpperCase()
      const at = now()
      const out: QueueItem[] = []
      let k = 0
      for (const g of groups.values()) {
        const item: QueueItem = {
          id: `${base}.${++k}.${randomUUID().slice(0, 8)}` as QueueId,
          traceId: req.traceId,
          tenant: req.tenant,
          destination: g.destination,
          mailFrom: req.mailFrom,
          mailParams: req.mailParams,
          rcpts: g.rcpts.map((r) => ({ address: r.address, params: r.params, status: 'pending', attempts: 0 })),
          notes: req.notes,
          origin: req.origin,
          size: body.byteLength,
          queuedAt: at,
          nextAttemptAt: Math.max(at, req.holdUntil ?? at),
          attempts: 0,
          tlsPolicy: null,
          tlsAttempts: [],
          dsn: req.dsn,
          priority: req.priority ?? 0,
          ...(req.holdUntil === undefined ? {} : { holdUntil: req.holdUntil }),
        }
        items.set(item.id, { item, body, lease: null })
        out.push(item)
      }
      for (const item of out) if (item.nextAttemptAt <= at) queueMicrotask(() => notify(item.destination))
      return out
    },
    async lease(destination, limit, leaseMs) {
      const at = now()
      if (isSuspended(destination)) return []
      const key = destKey(destination)
      const ready = [...items.values()]
        .filter((e) => destKey(e.item.destination) === key && leasable(e, at))
        .sort((a, b) => b.item.priority - a.item.priority || a.item.queuedAt - b.item.queuedAt)
        .slice(0, limit)
      return ready.map((e) => {
        // contract 3: an expired lease was one attempt that ended as deferred
        if (e.lease) e.item = { ...e.item, attempts: e.item.attempts + 1 }
        e.lease = { token: randomUUID(), expiresAt: at + leaseMs }
        return { item: e.item, token: e.lease.token, expiresAt: e.lease.expiresAt }
      })
    },
    async ready() {
      const at = now()
      const by = new Map<string, { destination: Destination; count: number; nextAt: number }>()
      for (const e of items.values()) {
        if (e.item.quarantined || (e.lease && e.lease.expiresAt > at) || isSuspended(e.item.destination)) continue
        const key = destKey(e.item.destination)
        const g = by.get(key) ?? { destination: e.item.destination, count: 0, nextAt: Number.POSITIVE_INFINITY }
        g.count++
        g.nextAt = Math.min(g.nextAt, e.item.nextAttemptAt)
        by.set(key, g)
      }
      return [...by.values()]
    },
    async body(id) {
      const e = items.get(id)
      if (!e) throw new HarakaError('QUEUE_NOT_FOUND', `no item ${id}`)
      const bytes = e.body
      return new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes)
          c.close()
        },
      })
    },
    async complete(lease, rcpts) {
      const e = held(lease)
      if (!rcpts.some(live)) {
        items.delete(e.item.id)
        done.push(e.item.id)
        return
      }
      e.item = { ...e.item, rcpts, attempts: e.item.attempts + 1, nextAttemptAt: now() }
      e.lease = null
      queueMicrotask(() => notify(e.item.destination))
    },
    async defer(lease, nextAttemptAt, rcpts) {
      const e = held(lease)
      e.item = { ...e.item, rcpts, attempts: e.item.attempts + 1, nextAttemptAt }
      e.lease = null
      wakeAt(e.item.destination, nextAttemptAt)
    },
    async release(lease) {
      held(lease).lease = null
    },
    async quarantine(id, reason) {
      const e = items.get(id)
      if (!e) throw new HarakaError('QUEUE_NOT_FOUND', `no item ${id}`)
      e.item = { ...e.item, quarantined: { reason, at: now() } }
      e.lease = null
    },
    async get(id) {
      return items.get(id)?.item ?? null
    },
    async list(filter, page) {
      const at = now()
      const all = [...items.values()].filter((e) => matches(e.item, filter, at, e)).map((e) => e.item)
      const start = page.cursor ? Number(page.cursor) : 0
      const slice = all.slice(start, start + page.limit)
      return { items: slice, cursor: start + page.limit < all.length ? String(start + page.limit) : null }
    },
    async retryNow(filter) {
      const at = now()
      let n = 0
      for (const e of items.values()) {
        if (!matches(e.item, filter, at, e)) continue
        if (e.item.quarantined) {
          // as the stores do, only a filter that names the quarantined state releases them
          if (filter.state !== 'quarantined') continue
          const { quarantined: _q, ...released } = e.item
          e.item = { ...released, nextAttemptAt: at }
        } else if (e.item.nextAttemptAt <= at) continue
        else e.item = { ...e.item, nextAttemptAt: at }
        n++
        queueMicrotask(() => notify(e.item.destination))
      }
      return n
    },
    async remove(id) {
      const had = items.delete(id)
      if (had) done.push(id)
      return had
    },
    async suspend(target, until) {
      const key = suspendKey(target)
      if (until !== null && until <= now()) suspended.delete(key)
      else suspended.set(key, until)
      for (const e of items.values()) {
        if (suspendKeysOf(e.item.destination).includes(key)) wakeAt(e.item.destination, until ?? now())
      }
    },
    async suspension(target) {
      const until = suspended.get(suspendKey(target))
      return until === undefined || (until !== null && until <= now()) ? null : { until }
    },
    async rebind(filter, pool) {
      return move(filter, (d) => withPool(d, pool), false)
    },
    async bounceMatching(filter, reason) {
      checkBounceReason(reason)
      return move(filter, (d) => bounceDestination(d, reason), true)
    },
    async stats(): Promise<QueueStats> {
      const byClass = new Map<TrafficClass, number>()
      let bytes = 0
      let oldest: number | null = null
      for (const { item } of items.values()) {
        byClass.set(item.destination.class, (byClass.get(item.destination.class) ?? 0) + 1)
        bytes += item.size
        oldest = oldest === null ? item.queuedAt : Math.min(oldest, item.queuedAt)
      }
      const byClassState = new Map<string, { class: TrafficClass; state: QueueState; count: number }>()
      for (const { item, lease } of items.values()) {
        const state: QueueState = lease ? 'leased' : item.nextAttemptAt > now() ? 'deferred' : 'ready'
        const k = `${item.destination.class}\0${state}`
        const row = byClassState.get(k) ?? { class: item.destination.class, state, count: 0 }
        row.count++
        byClassState.set(k, row)
      }
      return { items: items.size, bytes, byClass, oldest, byClassState: [...byClassState.values()] }
    },
    async summary(by, filter, page) {
      const at = now()
      const rows = [...items.values()]
        .filter(({ item }) => groupMatches(item.destination, item.tenant, filter))
        .map(({ item, lease }) => ({
          key: groupKey(item.destination, item.tenant, by),
          state: (item.quarantined
            ? 'quarantined'
            : lease
              ? 'leased'
              : item.nextAttemptAt > at
                ? 'deferred'
                : 'ready') as QueueState,
          queuedAt: item.queuedAt,
          next: item.nextAttemptAt,
          rcpts: item.rcpts,
        }))
      return summarize(rows, page)
    },
    onReady(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async close() {
      closed = true
      for (const t of timers) clearTimeout(t)
      timers.clear()
      listeners.clear()
    },
  }
  return store
}
