import { randomUUID } from 'node:crypto'
import { HarakaError, type QueueId } from '@haraka/core'
import {
  type Destination,
  type Lease,
  type QueueFilter,
  type QueueItem,
  type QueueRecipient,
  type QueueState,
  type QueueStats,
  type QueueStore,
  suspendKey,
  suspendKeysOf,
  type TrafficClass,
} from '@haraka/queue'

const destKey = (d: Pick<Destination, 'class' | 'domain'>) => `${d.class}|${d.domain}`

interface Entry {
  item: QueueItem
  body: Uint8Array
  lease: { token: string; expiresAt: number } | null
}

/** What `complete`/`defer` recorded, for tests that check the terminal-event rule. */
export interface Recorded {
  readonly op: 'complete' | 'defer' | 'expired'
  readonly id: QueueId
  readonly rcpts: readonly QueueRecipient[]
  readonly nextAttemptAt?: number
}

export interface MemoryQueue extends QueueStore {
  readonly log: Recorded[]
  /** Makes `body()` throw until reset (a queue I/O failure). */
  failBody: boolean
  /** Makes `ready()` throw until reset. */
  failReady: boolean
}

/**
 * A small in-memory QueueStore following the TSDoc contract: one holder per lease, expired leases become one deferral
 * of the lost attempt before the item is leased again, and items leave once no recipient is pending or deferred.
 */
export function memoryQueue(opts: { now?: () => number } = {}): MemoryQueue {
  const now = opts.now ?? Date.now
  const entries = new Map<QueueId, Entry>()
  const listeners = new Set<(d: Destination) => void>()
  const suspended = new Map<string, number | null>()
  const log: Recorded[] = []
  let n = 0
  const wake = (d: Destination) => {
    for (const l of listeners) l(d)
  }
  const held = (e: Entry, lease: Lease) => {
    if (e.lease?.token !== lease.token) throw new HarakaError('QUEUE_LEASE_LOST', `lease on ${e.item.id} lost`)
  }
  const isSuspended = (d: Destination) =>
    suspendKeysOf(d).some((k) => {
      const until = suspended.get(k)
      return until !== undefined && (until === null || until > now())
    })
  /** Contract 3: a lease past its expiry ends that attempt as deferred, once. */
  const expire = (e: Entry) => {
    if (!e.lease || e.lease.expiresAt > now()) return
    e.lease = null
    const rcpts = e.item.rcpts.map((r) =>
      r.status === 'pending' || r.status === 'deferred'
        ? { ...r, status: 'deferred' as const, attempts: r.attempts + 1 }
        : r,
    )
    e.item = { ...e.item, rcpts, attempts: e.item.attempts + 1 }
    log.push({ op: 'expired', id: e.item.id, rcpts })
  }
  const open = (rcpts: readonly QueueRecipient[]) =>
    rcpts.some((r) => r.status === 'pending' || r.status === 'deferred')
  const matches = (item: QueueItem, f: QueueFilter) =>
    (f.class === undefined || item.destination.class === f.class) &&
    (f.domain === undefined || item.destination.domain === f.domain) &&
    (f.rcpt === undefined || item.rcpts.some((r) => r.address.address === f.rcpt))

  const queue: MemoryQueue = {
    name: 'memory',
    log,
    failBody: false,
    failReady: false,
    enqueueMany: () => Promise.reject(new Error('not in the deliver tests')),
    async enqueue(req) {
      const body = new Uint8Array(await new Response(req.body).arrayBuffer())
      const groups = new Map<string, { destination: Destination; rcpts: QueueRecipient[] }>()
      for (const r of req.rcpts) {
        const k = `${destKey(r.destination)}|${r.destination.transport}`
        const g = groups.get(k) ?? { destination: r.destination, rcpts: [] }
        g.rcpts.push({ address: r.address, params: r.params, status: 'pending', attempts: 0 })
        groups.set(k, g)
      }
      const items: QueueItem[] = []
      for (const { destination, rcpts } of groups.values()) {
        const item: QueueItem = {
          id: `Q${++n}` as QueueId,
          traceId: req.traceId,
          tenant: req.tenant,
          destination,
          mailFrom: req.mailFrom,
          mailParams: req.mailParams,
          rcpts,
          notes: req.notes,
          origin: req.origin,
          size: body.byteLength,
          queuedAt: now(),
          nextAttemptAt: now(),
          attempts: 0,
          tlsPolicy: null,
          tlsAttempts: [],
          dsn: req.dsn,
          priority: req.priority ?? 0,
        }
        entries.set(item.id, { item, body, lease: null })
        items.push(item)
      }
      for (const i of items) wake(i.destination)
      return items
    },
    async lease(destination, limit, leaseMs) {
      if (isSuspended(destination)) return []
      const out: Lease[] = []
      const ready = [...entries.values()]
        .filter((e) => {
          expire(e)
          return (
            !e.lease &&
            !e.item.quarantined &&
            destKey(e.item.destination) === destKey(destination) &&
            e.item.nextAttemptAt <= now()
          )
        })
        .sort((a, b) => b.item.priority - a.item.priority || a.item.queuedAt - b.item.queuedAt)
      for (const e of ready.slice(0, limit)) {
        e.lease = { token: randomUUID(), expiresAt: now() + leaseMs }
        out.push({ item: e.item, token: e.lease.token, expiresAt: e.lease.expiresAt })
      }
      return out
    },
    async ready() {
      if (queue.failReady) throw new HarakaError('QUEUE_IO', 'queue unavailable', { temporary: true })
      const by = new Map<string, { destination: Destination; count: number; nextAt: number }>()
      for (const e of entries.values()) {
        expire(e)
        if (e.lease || e.item.quarantined || isSuspended(e.item.destination)) continue
        const k = destKey(e.item.destination)
        const r = by.get(k) ?? { destination: e.item.destination, count: 0, nextAt: Number.POSITIVE_INFINITY }
        r.count++
        r.nextAt = Math.min(r.nextAt, e.item.nextAttemptAt)
        by.set(k, r)
      }
      return [...by.values()]
    },
    async body(id) {
      const e = entries.get(id)
      if (!e || queue.failBody) throw new HarakaError('QUEUE_NOT_FOUND', `no item ${id}`)
      const bytes = e.body
      return new ReadableStream({
        start(c) {
          c.enqueue(bytes)
          c.close()
        },
      })
    },
    async complete(lease, rcpts) {
      const e = entries.get(lease.item.id)
      if (!e) throw new HarakaError('QUEUE_LEASE_LOST', 'item gone')
      held(e, lease)
      log.push({ op: 'complete', id: e.item.id, rcpts })
      e.lease = null
      e.item = { ...e.item, rcpts, attempts: e.item.attempts + 1 }
      if (!open(rcpts)) entries.delete(e.item.id)
    },
    async defer(lease, nextAttemptAt, rcpts) {
      const e = entries.get(lease.item.id)
      if (!e) throw new HarakaError('QUEUE_LEASE_LOST', 'item gone')
      held(e, lease)
      log.push({ op: 'defer', id: e.item.id, rcpts, nextAttemptAt })
      e.lease = null
      e.item = { ...e.item, rcpts, attempts: e.item.attempts + 1, nextAttemptAt }
      if (!open(rcpts)) entries.delete(e.item.id)
    },
    async release(lease) {
      const e = entries.get(lease.item.id)
      if (e?.lease?.token !== lease.token) return
      e.lease = null
      wake(e.item.destination)
    },
    async quarantine(id, reason) {
      const e = entries.get(id)
      if (e) e.item = { ...e.item, quarantined: { reason, at: now() } }
    },
    async get(id) {
      return entries.get(id)?.item ?? null
    },
    async list(filter, page) {
      const items = [...entries.values()].map((e) => e.item).filter((i) => matches(i, filter))
      return { items: items.slice(0, page.limit), cursor: null }
    },
    async retryNow(filter) {
      let count = 0
      for (const e of entries.values()) {
        if (!matches(e.item, filter)) continue
        e.item = { ...e.item, nextAttemptAt: now() }
        count++
        wake(e.item.destination)
      }
      return count
    },
    async remove(id) {
      return entries.delete(id)
    },
    async suspend(target, until) {
      suspended.set(suspendKey(target), until)
    },
    async suspension(target) {
      const until = suspended.get(suspendKey(target))
      return until === undefined || (until !== null && until <= now()) ? null : { until }
    },
    async rebind() {
      throw new Error('rebind: not used by the delivery step')
    },
    async bounceMatching() {
      throw new Error('bounceMatching: not used by the delivery step')
    },
    async summary() {
      throw new Error('summary: not used by the delivery step')
    },
    async stats(): Promise<QueueStats> {
      const byClass = new Map<TrafficClass, number>()
      let bytes = 0
      let oldest: number | null = null
      const byClassState = new Map<string, { class: TrafficClass; state: QueueState; count: number }>()
      for (const { item, lease } of entries.values()) {
        byClass.set(item.destination.class, (byClass.get(item.destination.class) ?? 0) + 1)
        bytes += item.size
        oldest = oldest === null ? item.queuedAt : Math.min(oldest, item.queuedAt)
        const state: QueueState = lease ? 'leased' : item.nextAttemptAt > Date.now() ? 'deferred' : 'ready'
        const k = `${item.destination.class}\0${state}`
        const row = byClassState.get(k) ?? { class: item.destination.class, state, count: 0 }
        row.count++
        byClassState.set(k, row)
      }
      return { items: entries.size, bytes, byClass, oldest, byClassState: [...byClassState.values()] }
    },
    onReady(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async close() {
      listeners.clear()
    },
  }
  return queue
}
