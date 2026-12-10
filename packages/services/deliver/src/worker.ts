import { AbortError, type Logger, type Metrics, type Reply } from '@haraka/core'
import type { AttemptEnd, Destination, Lease, QueueItem, QueueRecipient, QueueStore, TrafficClass } from '@haraka/queue'
import { deliveryLogContext } from '@haraka/queue'
import type { DeliverService, RecipientOutcome } from './index.ts'
import { eventMessageId, localSubscribed, publishLocal } from './events.ts'
import { failedDsn, reply } from './replies.ts'

/** Seconds between attempts; past the end a still-deferred recipient bounces with 5.4.7. About four days in all. */
export const LOCAL_RETRY_SCHEDULE: readonly number[] = [
  60, 300, 900, 1800, 3600, 7200, 14_400, 28_800, 57_600, 86_400, 86_400, 86_400,
]

export interface LocalDeliveryOptions {
  readonly queue: QueueStore
  readonly deliver: DeliverService
  /** Process-scoped (`worker:<n>`); attempt lines are bound to queue_id and txn_id. */
  readonly log: Logger
  /** Attempts in flight at once. Default 32. */
  readonly concurrency?: number
  /** Default 5 minutes. A lease that expires is turned into a deferral by the queue store. */
  readonly leaseMs?: number
  readonly retrySchedule?: readonly number[]
  /** Traffic classes this worker takes. Default `['local']`. */
  readonly classes?: readonly TrafficClass[]
  /**
   * Called with the recipients an attempt bounced or delivered, before the attempt is recorded (the queue drops the
   * message once every recipient is final), to queue their DSNs. A rejection leaves the attempt unrecorded: the lease
   * expires and the item is tried again.
   */
  readonly report?: (item: QueueItem, rcpts: readonly QueueRecipient[]) => Promise<void>
  /** Terminal events of each attempt (AttemptEnd), for counters and `delivered` hooks. */
  readonly onAttemptEnd?: (item: QueueItem, ends: readonly AttemptEnd[]) => void
  /** Counts loop failures (`local_delivery_errors_total`). */
  readonly metrics?: Metrics
  readonly now?: () => number
}

export interface LocalDeliveryHandle {
  readonly active: number
  /** Stops leasing, waits for attempts in flight up to the deadline, then aborts the rest (they defer). */
  drain(deadlineMs: number): Promise<void>
  close(): Promise<void>
}

const DELIVERED = reply(250, '2.0.0', 'Delivered to the mail store')
/** Wait before asking the queue again after it failed. */
const QUEUE_RETRY_MS = 5000

/** Leases `local` destinations as they become ready and delivers them through the DeliverService (07 §4.2). */
export function startLocalDelivery(opts: LocalDeliveryOptions): LocalDeliveryHandle {
  const { queue, deliver, log } = opts
  const now = opts.now ?? Date.now
  const concurrency = opts.concurrency ?? 32
  const leaseMs = opts.leaseMs ?? 300_000
  const schedule = opts.retrySchedule ?? LOCAL_RETRY_SCHEDULE
  const classes = new Set(opts.classes ?? ['local'])
  const controller = new AbortController()
  const inflight = new Set<Promise<void>>()
  let stopping = false
  let pumping = false
  let again = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const arm = (at: number) => {
    clearTimeout(timer)
    timer = undefined
    if (stopping || at === Number.POSITIVE_INFINITY) return
    timer = setTimeout(kick, Math.max(0, at - now()))
    timer.unref()
  }

  const errors = opts.metrics?.counter('local_delivery_errors_total', 'Local delivery loop failures', ['step'])
  /** A bug in the loop costs one attempt, never the process (00 §1.3). */
  const crashed = (step: string, err: unknown) => {
    errors?.inc({ step })
    log.crit(`local delivery ${step} failed`, err instanceof Error ? err : new Error(String(err)))
  }

  function kick(): void {
    if (stopping) return
    if (pumping) {
      again = true
      return
    }
    pumping = true
    pump()
      .catch((err: unknown) => crashed('pump', err))
      .finally(() => {
        pumping = false
        // a kick between the pump's last check and here would otherwise be lost
        if (again) kick()
      })
  }

  /**
   * Destinations the last `ready()` found due. Each finished attempt refills from these first: `ready()` walks the
   * whole queue, and calling it after every attempt made a backlog cost O(n) per message.
   */
  let due: Destination[] = []

  /** Leases from `destinations` while there is room; true when the room is full. */
  async function refill(destinations: readonly Destination[]): Promise<boolean> {
    for (const d of destinations) {
      const room = concurrency - inflight.size
      if (room <= 0 || stopping) break
      for (const lease of await queue.lease(d, room, leaseMs, controller.signal)) track(attempt(lease))
    }
    return concurrency - inflight.size <= 0
  }

  async function pump(): Promise<void> {
    do {
      again = false
      let next = Number.POSITIVE_INFINITY
      try {
        if (await refill(due)) continue
        due = []
        for (const r of await queue.ready(controller.signal)) {
          if (!classes.has(r.destination.class)) continue
          if (r.nextAt > now()) next = Math.min(next, r.nextAt)
          else due.push(r.destination)
        }
        await refill(due)
      } catch (err) {
        if (stopping) return
        log.error('local delivery: queue unavailable', err as Error)
        next = now() + QUEUE_RETRY_MS
      }
      arm(next)
    } while (again && !stopping)
  }

  function track(p: Promise<void>): void {
    inflight.add(p)
    p.catch((err: unknown) => crashed('attempt', err)).finally(() => {
      inflight.delete(p)
      kick()
    })
  }

  async function attempt(lease: Lease): Promise<void> {
    const item = lease.item
    const alog = log.child({ ...deliveryLogContext(item), origin: 'deliver' })
    const signal = controller.signal
    let outcomes: ReadonlyMap<string, RecipientOutcome> | null = null
    let failure: Reply | null = null
    try {
      outcomes = await deliver.deliver(item, { open: () => queue.body(item.id, signal) }, signal)
    } catch (err) {
      if (signal.aborted) {
        alog.info('attempt interrupted by shutdown')
        failure = reply(451, '4.3.2', 'Delivery interrupted, will retry')
      } else {
        alog.error('attempt failed', err as Error)
        failure = reply(451, '4.3.0', 'Local delivery failed, will retry')
      }
    }
    const expired = failure?.enhanced !== '4.3.2' && item.attempts >= schedule.length
    const timedOut = new Set<QueueRecipient>()
    const updated = item.rcpts.map((r): QueueRecipient => {
      if (r.status === 'delivered' || r.status === 'bounced') return r
      const o = outcomes?.get(r.address.address)
      const attempts = r.attempts + 1
      if (o === undefined || o.outcome === 'deferred') {
        const why = o?.outcome === 'deferred' ? o.reply : (failure ?? reply(451, '4.3.0', 'No outcome for recipient'))
        if (!expired) return { ...r, attempts, status: 'deferred', lastReply: why }
        const bounce = reply(550, '5.4.7', `Delivery time expired: ${why.lines.join(' ')}`)
        const ended: QueueRecipient = { ...r, attempts, status: 'bounced', lastReply: bounce, dsn: failedDsn(bounce) }
        timedOut.add(ended)
        return ended
      }
      if (o.outcome === 'rejected') return { ...r, attempts, status: 'bounced', lastReply: o.reply, dsn: o.dsn }
      return { ...r, attempts, status: 'delivered', lastReply: DELIVERED }
    })
    const attempted = updated.filter((r, i) => r !== item.rcpts[i])
    const pick = (s: QueueRecipient['status']) => attempted.filter((r) => r.status === s)
    const later = pick('deferred')
    const delayMs = failure?.enhanced === '4.3.2' ? 0 : (schedule[item.attempts] ?? 0) * 1000
    const failed = attempted.filter((r) => r.status !== 'delivered')
    // read before `complete`, which removes the body
    const messageId =
      failed.length && localSubscribed() ? await eventMessageId(() => queue.body(item.id, signal)) : null
    const nextAt = now() + delayMs
    try {
      const final = attempted.filter((r) => r.status !== 'deferred')
      if (final.length) await opts.report?.(item, final)
      if (later.length) await queue.defer(lease, nextAt, updated)
      else await queue.complete(lease, updated)
    } catch (err) {
      // the lease is gone; the queue turns the lost attempt into a deferral (QueueStore contract 3)
      alog.error('could not record the attempt', err as Error)
      return
    }
    if (failed.length && localSubscribed()) {
      const ended = (type: 'bounced' | 'deferred' | 'expired', rcpts: readonly QueueRecipient[]) =>
        publishLocal({
          type,
          item,
          attempt: item.attempts + 1,
          messageId,
          recipients: rcpts.map((r) => ({
            address: r.address.address,
            reply: r.lastReply as Reply,
            account: null,
            mailbox: null,
          })),
          ...(type === 'deferred' && { nextAttemptAt: nextAt }),
        })
      ended(
        'bounced',
        pick('bounced').filter((r) => !timedOut.has(r)),
      )
      ended('expired', [...timedOut])
      ended('deferred', later)
    }
    alog.info(
      `attempt ${item.attempts + 1}: ${pick('delivered').length} delivered, ${pick('bounced').length} bounced, ${later.length} deferred`,
    )
    opts.onAttemptEnd?.(item, ends(item, pick('delivered'), pick('bounced'), later, delayMs))
  }

  const unsubscribe = queue.onReady((d) => {
    if (classes.has(d.class)) kick()
  })
  kick()

  async function drain(deadlineMs: number): Promise<void> {
    stopping = true
    unsubscribe()
    clearTimeout(timer)
    const all = () => Promise.all([...inflight])
    let t: ReturnType<typeof setTimeout> | undefined
    const late = await Promise.race([
      all().then(() => false),
      new Promise<boolean>((resolve) => {
        t = setTimeout(() => resolve(true), deadlineMs)
      }),
    ])
    clearTimeout(t)
    if (late) controller.abort(new AbortError('ABORT_DRAIN', 'local delivery is draining'))
    await all()
  }

  return {
    get active() {
      return inflight.size
    },
    drain,
    close: () => drain(0),
  }

  function ends(
    item: QueueItem,
    delivered: readonly QueueRecipient[],
    bounced: readonly QueueRecipient[],
    later: readonly QueueRecipient[],
    delayMs: number,
  ): AttemptEnd[] {
    const attemptNo = item.attempts + 1
    const out: AttemptEnd[] = []
    if (delivered.length) {
      out.push({
        event: 'delivered',
        attempt: attemptNo,
        report: {
          host: 'localhost',
          ip: '',
          response: DELIVERED,
          delayMs: now() - item.queuedAt,
          port: 0,
          mode: 'STORE',
          delivered,
          secured: false,
          authenticated: false,
          tls: null,
        },
      })
    }
    if (bounced.length)
      out.push({ event: 'bounce', attempt: attemptNo, error: bounced[0]?.lastReply as Reply, rcpts: bounced })
    if (later.length) {
      const error = later[0]?.lastReply as Reply
      out.push({ event: 'deferred', attempt: attemptNo, info: { delayMs, error: error.lines.join(' '), rcpts: later } })
    }
    return out
  }
}
