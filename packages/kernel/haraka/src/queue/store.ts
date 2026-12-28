import type { BounceCategory, Cancellable, HarakaError, QueueId, TenantId } from '#core'
import type { Destination, EnqueueRequest, QueueItem, QueueRecipient, TrafficClass } from './item.ts'

export type QueueErrorCode = 'QUEUE_FULL' | 'QUEUE_IO' | 'QUEUE_NOT_FOUND' | 'QUEUE_LEASE_LOST' | 'QUEUE_CORRUPT'
export type QueueError = HarakaError<QueueErrorCode>

export interface Lease {
  readonly item: QueueItem
  /** Opaque; a lease past `expiresAt` may be handed to another worker (Postgres SKIP LOCKED leases, 06 S7). */
  readonly token: string
  readonly expiresAt: number
}

export interface QueueFilter {
  readonly id?: QueueId
  readonly class?: TrafficClass
  readonly domain?: string
  readonly tenant?: TenantId
  readonly from?: string
  readonly rcpt?: string
  readonly state?: 'ready' | 'deferred' | 'leased' | 'quarantined'
  readonly olderThan?: number
  readonly campaign?: string
  /** Items bound to this egress pool (`Destination.pool`). */
  readonly pool?: string
  /** Items with a deferred recipient whose last failure is of this category (`QueueRecipient.category`). */
  readonly category?: BounceCategory
}

/**
 * What `suspend` holds: a destination domain, one tenant's campaign, or an egress pool. The store holds the items bound
 * to the pool; outbound holds those its pool selection sends there (`suspension`).
 */
export type SuspendTarget =
  | Pick<Destination, 'class' | 'domain'>
  | { readonly tenant: TenantId | null; readonly campaign: string }
  | { readonly pool: string }

/** The key a store keeps a suspension of `t` under; a domain's is `<class>|<domain>`, as `.suspended.json` has it. */
export function suspendKey(t: SuspendTarget): string {
  if ('class' in t) return `${t.class}|${t.domain.toLowerCase()}`
  if ('campaign' in t) return JSON.stringify(['campaign', t.tenant, t.campaign])
  return JSON.stringify(['pool', t.pool])
}

/** The keys of the suspensions that hold the items of `d`: its domain's, its campaign's and its pool's. */
export function suspendKeysOf(d: Destination): string[] {
  const keys = [suspendKey({ class: d.class, domain: d.domain })]
  if (d.campaign !== undefined) keys.push(suspendKey({ tenant: d.tenant ?? null, campaign: d.campaign }))
  if (d.pool !== undefined) keys.push(suspendKey({ pool: d.pool }))
  return keys
}

export type QueueState = 'ready' | 'deferred' | 'leased' | 'quarantined'

/** What `summary` groups the queue by. */
export type QueueGroupBy = 'domain' | 'tenant' | 'campaign' | 'pool'

/** The destination fields `summary` filters on. */
export type QueueGroupFilter = Pick<QueueFilter, 'class' | 'domain' | 'tenant' | 'campaign' | 'pool'>

/** One group of `summary`. */
export interface QueueGroup {
  /** The group's domain, tenant, campaign or pool; null for the items that have none. */
  readonly key: string | null
  readonly ready: number
  readonly deferred: number
  readonly leased: number
  readonly quarantined: number
  /** When its oldest item was queued. */
  readonly oldest: number
  /** The earliest next attempt of its deferred items; null when none waits. */
  readonly nextAttempt: number | null
  /** With `page.categories`: the deferred recipients of its waiting items by the category of their last failure. */
  readonly categories?: Readonly<Partial<Record<BounceCategory, number>>>
}

/** A destination of a shared store: its id in that store, its key, or `'*'` for every destination. */
export type QueueHintTarget = number | string

export interface QueueStats {
  readonly items: number
  readonly bytes: number
  readonly byClass: ReadonlyMap<TrafficClass, number>
  readonly oldest: number | null
  /** Items per class and state; a class and state with no item has no row. */
  readonly byClassState: readonly {
    readonly class: TrafficClass
    readonly state: QueueState
    readonly count: number
  }[]
}

/**
 * # Queue store contract
 *
 * The FS store is the default and reads a v3 queue directory in place (01 §10 C4); Postgres follows in 4.x behind the
 * same interface (00 §3.2.7). Every store must pass the queue conformance tests, which check:
 *
 * 1. **Durability:** `enqueue` resolves only after the item and its body are durable (fsync + rename for FS), because
 *    the client gets its 250 after it.
 * 2. **One holder:** a leased item is handed to no other worker until the lease is completed, deferred, released or
 *    expired.
 * 3. **Terminal events:** each attempt ends as `AttemptEnd` describes (outbound.ts): every recipient of the attempt is
 *    reported exactly once, as delivered, bounced or deferred, or the whole item once as delayed. `complete` and `defer`
 *    record those outcomes atomically with the item state, and an expired lease is turned into one `deferred` for the
 *    lost attempt before the item is leased again.
 * 4. **No loss, no duplicates:** across crashes, an item is either still queued or its recipients' outcomes are
 *    recorded; a recipient recorded as delivered or bounced is never attempted again.
 * 5. **Queued event:** `enqueue` reads the body through `queuedEvents` (events.ts) and publishes `haraka:queue:queued`
 *    once the items are durable, so event export sees every way mail enters the queue.
 */
export interface QueueStore {
  readonly name: string
  enqueue(req: EnqueueRequest, signal?: Cancellable): Promise<readonly QueueItem[]>
  /**
   * Queues several requests, each as `enqueue` would, and resolves with each one's items once all are durable. A
   * rejection queued none of them. The SQL stores write all the bodies into one blob and commit all the items in one
   * transaction with one fsync, so a batch of single-recipient messages costs about what one message does.
   */
  enqueueMany(reqs: readonly EnqueueRequest[], signal?: Cancellable): Promise<readonly (readonly QueueItem[])[]>
  /** Ready items for one destination queue, oldest-priority first. */
  lease(destination: Destination, limit: number, leaseMs: number, signal?: Cancellable): Promise<readonly Lease[]>
  /** Destinations with ready items, for the scheduler. */
  ready(
    signal?: Cancellable,
  ): Promise<readonly { readonly destination: Destination; readonly count: number; readonly nextAt: number }[]>
  body(id: QueueId, signal?: Cancellable): Promise<ReadableStream<Uint8Array>>
  /** Records per-recipient outcomes; removes the item when no recipient is pending or deferred. */
  complete(lease: Lease, rcpts: readonly QueueRecipient[], signal?: Cancellable): Promise<void>
  defer(lease: Lease, nextAttemptAt: number, rcpts: readonly QueueRecipient[], signal?: Cancellable): Promise<void>
  release(lease: Lease): Promise<void>
  quarantine(id: QueueId, reason: string, signal?: Cancellable): Promise<void>
  // admin API (00 §7): inspect, retry now, delete, suspend a destination
  get(id: QueueId, signal?: Cancellable): Promise<QueueItem | null>
  list(
    filter: QueueFilter,
    page: { readonly cursor?: string; readonly limit: number },
    signal?: Cancellable,
  ): Promise<{ readonly items: readonly QueueItem[]; readonly cursor: string | null }>
  retryNow(filter: QueueFilter, signal?: Cancellable): Promise<number>
  /**
   * True when the item is removed, false when there is none. `'pending'`: the item is under delivery by a lease this
   * store holds in memory (the FS store's `exclusive` and `partition` modes); it goes when that attempt ends.
   */
  remove(id: QueueId, signal?: Cancellable): Promise<boolean | 'pending'>
  /** Holds the target's items until `until` (null: until resumed); an `until` in the past resumes them. */
  suspend(target: SuspendTarget, until: number | null): Promise<void>
  /**
   * The target's suspension now: when it ends (null: when resumed), or null when it is not suspended. Outbound asks it
   * for the pool it picked for an item, which holds items the pool selection sends there, not only those bound to it.
   */
  suspension(target: SuspendTarget, signal?: Cancellable): Promise<{ readonly until: number | null } | null>
  /**
   * Binds the matching items to egress pool `pool` (null unbinds them), each moving to the ready queue of its new
   * destination. Leased and quarantined items are left as they are. Resolves to the number of items moved.
   */
  rebind(filter: QueueFilter, pool: string | null, signal?: Cancellable): Promise<number>
  /**
   * Fails the matching items as an operator's bounce: each gets `reason` as its destination's `bounce`
   * (`bounceDestination`) and is due now, so its next attempt bounces every pending recipient as a permanent failure
   * does, with the `bounce` hook, DSNs and events. Leased and quarantined items are left as they are, and a suspension
   * holds the bounce until it ends. Resolves to the number of items moved.
   */
  bounceMatching(filter: QueueFilter, reason: string, signal?: Cancellable): Promise<number>
  stats(signal?: Cancellable): Promise<QueueStats>
  /**
   * The queue grouped by domain, tenant, campaign or egress pool, ordered by key (null first), a page of groups at a
   * time: the admin view of a million-item queue. The SQL stores count in the database and load no item. `cursor`
   * comes from the previous page; a malformed one is a RangeError. `categories` adds each group's failure categories,
   * which the SQL stores read from the recipients of the page's waiting items: it costs a pass over those.
   */
  summary(
    by: QueueGroupBy,
    filter: QueueGroupFilter,
    page: { readonly cursor?: string; readonly limit: number; readonly categories?: boolean },
    signal?: Cancellable,
  ): Promise<{ readonly groups: readonly QueueGroup[]; readonly cursor: string | null }>
  /** Wake-ups when items become ready, so schedulers do not poll. */
  onReady(listener: (destination: Destination) => void): () => void
  /**
   * A wake-up from outside this process (a change feed): fires `onReady` for `target` when it has ready items. Stores
   * shared by several processes implement it; `hintQueue` reaches every worker.
   */
  hint?(target: QueueHintTarget): Promise<void>
  close(): Promise<void>
}

/**
 * The v3 queue file name fields, `<queueTime>_<nextAttempt>_<attempts>_<pid>_<uniq>_<counter>_<host>` (v3
 * outbound/qfile.js). The FS store parses these and the length-prefixed JSON todo + message body, and writes the same
 * format while v3 interop is configured.
 */
export interface V3QueueFileName {
  readonly queueTime: number
  readonly nextAttempt: number
  readonly attempts: number
  readonly pid: number
  readonly uniq: string
  readonly counter: number
  readonly host: string
}
