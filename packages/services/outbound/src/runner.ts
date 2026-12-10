import diagnostics_channel from 'node:diagnostics_channel'
import type {
  BounceCategory,
  Clock,
  Counter,
  DnsResolver,
  EnhancedStatus,
  HarakaError,
  HookKernel,
  Logger,
  Metrics,
  Reply,
  TlsaRecord,
} from '@haraka/core'
import type {
  DeferInfo,
  DeliveryAttempt,
  DeliveryReport,
  Destination,
  Lease,
  MxHost,
  OutboundHooks,
  OutboundTransport,
  QueueErrorCode,
  QueueItem,
  QueueRecipient,
  QueueStore,
  RecipientOutcome,
  TlsAttempt,
  TlsPolicy,
} from '@haraka/queue'
import { headerValue, readHeaderBlock, stripHeader, tlsRequiredNo } from './headers.ts'
import { messageIdOf, watchMessageId } from '@haraka/queue'
import { type BounceRule, classifyReply, shippedBounceRules } from './bounce.ts'
import { planRetry, retryClass } from './classify.ts'
import { WeightedRotation } from './egress.ts'
import { providerOf } from './providers.ts'
import { isLocal, localReply } from './client.ts'
import type { DsnAction } from './dsn.ts'
import { type DsnSubject, notifies, type PrepareGenerated, queueDsn } from './dsn-queue.ts'
import type { StsResolver } from './mta-sts.ts'
import { resolveMx, type RouteFailure } from './mx.ts'
import { BOUNCE_LANE, routedByDns, type UnverifiedPolicy } from '@haraka/queue'
import { basePolicy, filterMx, raiseTls, type TlsSettings } from './tls-policy.ts'
import type { TlsReportCollector } from './tls-rpt.ts'
import type { Site } from './site.ts'
import type { TrafficShaper } from './traffic.ts'

export interface RelaySettings {
  readonly host: string
  readonly port: number
  readonly auth?: { readonly user: string; readonly pass: string }
  readonly lmtp?: boolean
  readonly implicitTls?: boolean
}

export interface RunnerSettings {
  /** This server's name: DSN Reporting-MTA and MAILER-DAEMON domain. */
  readonly me: string
  readonly maxConnections: number
  readonly maxPerDestination: number
  /** Per traffic class cap on concurrent attempts per destination (e.g. `dsn: 2`). */
  readonly classLimits: Readonly<Record<string, number>>
  readonly leaseMs: number
  readonly pollMs: number
  readonly retryScheduleMs: readonly number[]
  readonly maxAgeMs: number
  /** A deferred recipient gets one delay DSN once its message is this old (RFC 3464 `delayed`); 0 = never. */
  readonly delayNoticeMs: number
  readonly dsnRet: 'FULL' | 'HDRS'
  readonly dsnMaxFullBytes: number
  /** `[dsn] unverified`: DSNs to unverified senders. Default `drop`. */
  readonly dsnUnverified?: UnverifiedPolicy
  readonly tls: TlsSettings
  /** Smarthost for every remote destination without its own relay. */
  readonly relay: RelaySettings | null
  readonly quarantineAfterCrashes: number
  /**
   * Shares of a busy destination by `<tenant>/<campaign>` or `<tenant>` (outbound.ini `[fairness] weights`); 1 when
   * unlisted.
   */
  readonly fairWeights?: ReadonlyMap<string, number>
}

export interface RunnerOptions {
  readonly store: QueueStore
  readonly kernel: HookKernel<OutboundHooks>
  readonly transports: ReadonlyMap<string, OutboundTransport>
  readonly dns: DnsResolver
  readonly sts: StsResolver | null
  readonly tlsReports: TlsReportCollector | null
  readonly settings: () => RunnerSettings
  /** Scope `worker:<n>`; attempts bind queue_id, trace_id and the original txn_id. */
  readonly log: Logger
  readonly clock?: Pick<Clock, 'now'>
  readonly random?: () => number
  /** The bounce rule packs that give each failed recipient its category (and so its retry); unset: the shipped packs. */
  readonly bounceRules?: () => readonly BounceRule[]
  /** Readies a DSN for the queue: `pre_send_trans_email`, then DKIM for `me`. */
  readonly prepare?: PrepareGenerated
  /** True for a domain with mailboxes here: a DSN to it goes to the delivery step (class `local`), not to an MX. */
  readonly localDomain?: (domain: string) => Promise<boolean>
  /** Counts scheduler failures (`outbound_errors_total`). */
  readonly metrics?: Metrics
  /** Traffic shaping (outbound.ini `[shaping] enabled`); null or unset: limits per destination only, as v3. */
  readonly shaper?: () => TrafficShaper | null
}

/** The shaper and site an attempt was leased under. */
interface Egress {
  readonly shaper: TrafficShaper
  readonly site: Site
}

/** A store ready queue (a destination's tenant, campaign and pool) that may have items, and its `destKey`. */
interface ReadyQueue {
  readonly d: Destination
  readonly key: string
  readonly kicked: number
}

/** What shares one room: the ready queues of an MX site (traffic shaping) or of one destination. */
interface Scope {
  egress: Egress | null
  readonly queues: Map<string, ReadyQueue>
  /** Turns of the tenants' campaigns, by weight. */
  readonly rotation: WeightedRotation
  /** Per campaign, the index of its queue whose turn is next. */
  readonly turns: Map<string, number>
}

type Outcome = RecipientOutcome['outcome']
interface Ended {
  readonly rcpt: QueueRecipient
  readonly outcome: Outcome
  readonly reply: Reply
  readonly host?: string
  /** Dropped by a `deferred` handler's `discard`: no DSN. */
  readonly discarded?: boolean
  /** A failed recipient's bounce category. */
  readonly category?: BounceCategory
}

/** What one attempt did to its recipients, by final outcome (`AttemptEnd`). */
export type AttemptResults = Readonly<Record<'delivered' | 'bounced' | 'deferred' | 'delayed', number>>

/** The failed recipients of one attempt by bounce category; `bounced` includes those past the queue lifetime. */
export type AttemptFailures = Readonly<Record<'bounced' | 'deferred', Partial<Record<BounceCategory, number>>>>

/** `node:diagnostics_channel` messages of outbound delivery (core `DiagnosticChannels` style; tools/log-ids marks). */
export interface OutboundChannels {
  'haraka:delivery:start': {
    readonly queue: QueueItem['id']
    readonly attempt: number
    readonly destination: Destination
    readonly traceId: QueueItem['traceId']
    /** The transaction the message came from; the trace continues it. */
    readonly txn: QueueItem['origin']['txn']
  }
  'haraka:delivery:end': {
    readonly queue: QueueItem['id']
    readonly attempt: number
    readonly traceId: QueueItem['traceId']
    /** The destination's provider group (`providers.ts`). */
    readonly provider: string
    /** This attempt's own time. */
    readonly durationMs: number
    /** The item's age at the end of the attempt: queue time plus every retry so far. */
    readonly queuedMs: number
    readonly results: AttemptResults
    readonly failures: AttemptFailures
  }
  'haraka:delivery:delivered': RecipientsEnded
  'haraka:delivery:deferred': RecipientsEnded & { readonly nextAttemptAt: number }
  /** Refused, or dropped by a `deferred` handler's `discard`. */
  'haraka:delivery:bounced': RecipientsEnded
  /** Still deferred when the queue lifetime (`maxAgeMs`) ran out: bounced with 5.4.7. */
  'haraka:delivery:expired': RecipientsEnded
}

/** The recipients of one attempt that ended in one outcome, published once the queue recorded it (event export). */
export interface RecipientsEnded {
  /** The item as leased for the attempt. */
  readonly item: QueueItem
  readonly attempt: number
  /** The message's `Message-ID`, read only while someone subscribes. */
  readonly messageId: string | null
  readonly recipients: readonly {
    readonly address: string
    readonly reply: Reply
    /** The host that gave the reply; null when no host was reached. */
    readonly host: string | null
    /** Deferred, bounced and expired recipients: why (`@haraka/outbound` bounce rule packs). */
    readonly category?: BounceCategory
  }[]
  /** The address of the host the attempt delivered to; null when it delivered nothing. */
  readonly ip: string | null
  /** The MX site, egress source and pool of the attempt (traffic shaping); null without shaping. */
  readonly site: string | null
  readonly source: string | null
  readonly pool: string | null
}

const startChannel = diagnostics_channel.channel('haraka:delivery:start')
const endChannel = diagnostics_channel.channel('haraka:delivery:end')
const endedChannels = {
  delivered: diagnostics_channel.channel('haraka:delivery:delivered'),
  deferred: diagnostics_channel.channel('haraka:delivery:deferred'),
  bounced: diagnostics_channel.channel('haraka:delivery:bounced'),
  expired: diagnostics_channel.channel('haraka:delivery:expired'),
}
const endedSubscribed = () =>
  endedChannels.delivered.hasSubscribers ||
  endedChannels.deferred.hasSubscribers ||
  endedChannels.bounced.hasSubscribers ||
  endedChannels.expired.hasSubscribers

/** An item whose pool is suspended until resumed looks again after this: the resume cannot name the items. */
const POOL_RECHECK_MS = 60_000
/** A pool suspension takes effect within this, with one store read per pool per period. */
const POOL_SUSPENSION_TTL_MS = 1000
/** The first and the longest wait before an outcome the store failed to take is written again. */
const RECORD_RETRY_MS = 50
const RECORD_RETRY_MAX_MS = 2000

class UnrecordedOutcome extends Error {
  constructor(cause: Error) {
    super(`outcome not recorded: ${cause.message}`, { cause })
  }
}

const ok = (r: Reply) => r.code >= 200 && r.code < 300
const destKey = (d: Destination) =>
  `${d.class}\0${d.domain}\0${d.transport}\0${d.relay?.host ?? ''}:${d.relay?.port ?? ''}\0${d.lane ?? ''}\0${d.laneKey ?? ''}`
/** A destination's ready queue within it (`Destination.tenant`, `campaign`, `pool`); the runner's `destKey` omits these. */
const queueKey = (d: Destination) => `${d.tenant ?? ''}\0${d.campaign ?? ''}\0${d.pool ?? ''}`
const groupKey = (d: Destination) => `${d.tenant ?? ''}/${d.campaign ?? ''}`

/** The share of a tenant's campaign by `<tenant>/<campaign>`, else of the tenant by `<tenant>`, else 1. */
function weightOf(d: Destination, weights: ReadonlyMap<string, number> | undefined): number {
  if (!weights?.size) return 1
  const campaign = d.campaign === undefined ? undefined : weights.get(`${d.tenant ?? ''}/${d.campaign}`)
  return campaign ?? (d.tenant === undefined ? undefined : weights.get(d.tenant)) ?? 1
}

const isPending = (r: QueueRecipient) => r.status === 'pending' || r.status === 'deferred'

const replyOf = (d: { code: number; enhanced: EnhancedStatus; text: string | readonly string[] }): Reply => ({
  code: d.code,
  enhanced: d.enhanced,
  lines: typeof d.text === 'string' ? [d.text] : d.text,
})

/**
 * The outbound scheduler: leases ready items per destination within the concurrency limits, runs each attempt through
 * the outbound hooks and a transport, and records the outcome. Every attempt ends in terminal events covering each
 * recipient once (`AttemptEnd`): `delivered`, `bounce`, `deferred`, or `delayed` for a `send_email` DELAY. A crash
 * inside an attempt defers the item, and quarantines it after `quarantineAfterCrashes`; it never ends the process.
 */
export class OutboundRunner {
  readonly #o: RunnerOptions
  readonly #active = new Map<string, number>()
  readonly #limits = new Map<string, number>()
  readonly #kicking = new Map<string, boolean>()
  /** The scheduler's scopes by key: an MX site (`s\0<site>`) under traffic shaping, else a destination. */
  readonly #scopes = new Map<string, Scope>()
  #kicks = 0
  /** The store's answer per pool (`#poolSuspension`); the pools are the shaping rules', so few. */
  readonly #poolSuspensions = new Map<string, { at: number; held: { readonly until: number | null } | null }>()
  readonly #crashes = new Map<string, number>()
  readonly #inflight = new Set<Promise<void>>()
  /** Each attempt's outcomes by recipient and the host it reached, until its end is published. */
  readonly #tallies = new WeakMap<
    DeliveryAttempt,
    {
      results: Record<keyof AttemptResults, number>
      failures: Record<keyof AttemptFailures, Partial<Record<BounceCategory, number>>>
      mx: string | null
    }
  >()
  /** The header block of the body each attempt sent, watched while event export listens (`#messageId`). */
  readonly #heads = new WeakMap<DeliveryAttempt, ReturnType<typeof watchMessageId>>()
  readonly #abort = new AbortController()
  #total = 0
  #running = false
  #unsubscribe: (() => void) | null = null
  #timer: NodeJS.Timeout | null = null
  /** Attempts started since `start`, by final event, for health and tests. */
  readonly counts = { attempts: 0, delivered: 0, bounced: 0, deferred: 0, delayed: 0, crashed: 0 }

  readonly #errors: Counter | undefined

  constructor(opts: RunnerOptions) {
    this.#o = opts
    this.#errors = opts.metrics?.counter('outbound_errors_total', 'Outbound scheduler failures', ['step'])
  }

  get #now(): number {
    return (this.#o.clock ?? Date).now()
  }

  get active(): number {
    return this.#total
  }

  start(): void {
    if (this.#running) return
    this.#running = true
    this.#unsubscribe = this.#o.store.onReady((d) => this.kick(d))
    this.#timer = setInterval(() => void this.scan(), this.#o.settings().pollMs)
    this.#timer.unref()
    void this.scan()
  }

  /** Kicks every destination with items due now. */
  async scan(): Promise<void> {
    if (!this.#running) return
    try {
      const ready = await this.#o.store.ready(this.#abort.signal)
      const now = this.#now
      for (const r of ready) if (r.nextAt <= now) this.kick(r.destination)
    } catch (err) {
      this.#o.log.warn(`queue scan failed: ${(err as Error).message}`)
    }
  }

  #limit(d: Destination): number {
    const s = this.#o.settings()
    const configured = Math.min(s.classLimits[d.class] ?? s.maxPerDestination, s.maxPerDestination)
    return Math.min(this.#limits.get(destKey(d)) ?? configured, configured)
  }

  /**
   * Leases as many items of `d` as the limits allow, sharing them with the other ready queues of its scope: with
   * traffic shaping its MX site (`d`'s site is looked up first), else `d`'s destination alone.
   */
  kick(d: Destination): void {
    // `local` items belong to the delivery step (07 §4.2), which leases them itself
    if (!this.#running || d.class === 'local') return
    // a bounce sends nothing, so it takes no room at the recipient's site
    const shaper = d.lane === BOUNCE_LANE ? null : (this.#o.shaper?.() ?? null)
    if (!shaper) {
      this.#enter(`d\0${destKey(d)}`, d, null)
      return
    }
    const routed = viaRelay(d, this.#o.settings())
    const known = shaper.sites.peek(routed)
    if (known) {
      this.#enter(`s\0${known.id}`, d, { shaper, site: known })
      return
    }
    shaper.sites.resolve(routed, this.#abort.signal).then(
      (site) => this.#enter(`s\0${site.id}`, d, { shaper, site }),
      (err: unknown) => this.#schedulerFailed('fill', err),
    )
  }

  #enter(key: string, d: Destination, egress: Egress | null): void {
    let scope = this.#scopes.get(key)
    if (!scope) {
      scope = { egress, queues: new Map(), rotation: new WeightedRotation(), turns: new Map() }
      this.#scopes.set(key, scope)
    }
    scope.egress = egress
    scope.queues.set(`${destKey(d)}\0${queueKey(d)}`, { d, key: destKey(d), kicked: ++this.#kicks })
    this.#fillScope(key)
  }

  /** Re-entrant calls while a scope fills collapse into one more round. */
  #fillScope(key: string): void {
    if (this.#kicking.has(key)) {
      this.#kicking.set(key, true)
      return
    }
    this.#kicking.set(key, false)
    this.#fill(key)
      .catch((err: unknown) => this.#schedulerFailed('fill', err))
      .finally(() => {
        const again = this.#kicking.get(key)
        this.#kicking.delete(key)
        if (again) this.#fillScope(key)
      })
  }

  /** A bug in the scheduler costs one attempt, never the process (00 §1.3). */
  #schedulerFailed(step: string, err: unknown): void {
    this.#errors?.inc({ step })
    this.#o.log.crit(`outbound ${step} failed`, err instanceof Error ? err : new Error(String(err)))
  }

  /**
   * Leases what the scope has room for, round after round, until its room, its destinations' limits or its ready
   * queues run out. Each round takes no more of a site than its paths can take now (`room`).
   */
  async #fill(key: string): Promise<void> {
    const s = this.#o.settings()
    // a shaper waiter or a re-entrant kick may call after the fill that emptied the scope deleted it: nothing is ready
    // then, and the next kick makes a new scope
    const scope = this.#scopes.get(key)
    if (!scope) return
    for (;;) {
      let n = s.maxConnections - this.#total
      if (n <= 0 || !this.#running) return
      const egress = scope.egress
      if (egress) {
        const room = egress.shaper.room(egress.site)
        if (room.n === 0) {
          egress.shaper.wait(egress.site, key, () => this.#fillScope(key), room.waitMs)
          return
        }
        n = Math.min(n, room.n)
      }
      const shares = this.#shares(scope, n, s)
      const want = [...shares.values()].reduce((a, b) => a + b, 0)
      if (want === 0) return
      // held until each leased item has its path (`#reserve`), and slots taken before the leases await, so concurrent
      // fills of other scopes see them
      egress?.shaper.hold(egress.site, want)
      const entries = [...shares]
      for (const [q, k] of entries) this.#take((scope.queues.get(q) as ReadyQueue).key, k)
      const got = await Promise.all(entries.map(([q, k]) => this.#leaseQueue(scope, q, k, s)))
      let leased = 0
      for (const [i, { key: dest, leases }] of got.entries()) {
        this.#take(dest, -(entries[i] as [string, number])[1])
        leased += leases.length
      }
      egress?.shaper.hold(egress.site, leased - want)
      for (const { key: dest, leases } of got) for (const lease of leases) this.#start(lease, dest, egress)
      if (scope.queues.size === 0) {
        this.#scopes.delete(key)
        return
      }
    }
  }

  /**
   * Leases up to `want` items of one ready queue. A queue that gives less is taken as empty until it is kicked again,
   * unless a kick came while the lease ran.
   */
  async #leaseQueue(scope: Scope, q: string, want: number, s: RunnerSettings) {
    const { d, key, kicked } = scope.queues.get(q) as ReadyQueue
    let leases: readonly Lease[] = []
    try {
      leases = await this.#o.store.lease(d, want, s.leaseMs, this.#abort.signal)
    } catch (err) {
      this.#o.log.warn(`lease for ${d.domain} failed: ${(err as Error).message}`)
    }
    if (leases.length < want && scope.queues.get(q)?.kicked === kicked) scope.queues.delete(q)
    return { key, leases }
  }

  #take(key: string, n: number): void {
    this.#total += n
    const left = (this.#active.get(key) ?? 0) + n
    if (left) this.#active.set(key, left)
    else this.#active.delete(key)
  }

  /**
   * How many of `n` each ready queue of the scope takes, within its destination's limit. One queue (no tenant,
   * campaign or pool) takes them all; several share them in smooth weighted rotation by tenant and campaign
   * (`fairWeights`), the queues of one campaign (its domains and pools) taking turns, so a large campaign cannot starve a
   * small one at a busy site or destination.
   */
  #shares(scope: Scope, n: number, s: RunnerSettings): Map<string, number> {
    const free = new Map<string, number>()
    const freeOf = (q: ReadyQueue) => free.get(q.key) ?? this.#limit(q.d) - (this.#active.get(q.key) ?? 0)
    const shares = new Map<string, number>()
    if (scope.queues.size === 1) {
      const [q, queue] = scope.queues.entries().next().value as [string, ReadyQueue]
      const k = Math.min(n, freeOf(queue))
      if (k > 0) shares.set(q, k)
      return shares
    }
    const groups = new Map<string, { weight: number; queues: [string, ReadyQueue][] }>()
    for (const [q, queue] of scope.queues) {
      const g = groupKey(queue.d)
      const group = groups.get(g) ?? { weight: weightOf(queue.d, s.fairWeights), queues: [] }
      group.queues.push([q, queue])
      groups.set(g, group)
    }
    for (let i = 0; i < n; i++) {
      const members = [...groups]
        .filter(([, g]) => g.queues.some(([, queue]) => freeOf(queue) > 0))
        .map(([g, { weight }]) => ({ source: g, weight }))
      const g = scope.rotation.pick(members)
      if (g === null) break
      const { queues } = groups.get(g) as { queues: [string, ReadyQueue][] }
      const start = scope.turns.get(g) ?? 0
      for (let j = 0; j < queues.length; j++) {
        const [q, queue] = queues[(start + j) % queues.length] as [string, ReadyQueue]
        if (freeOf(queue) <= 0) continue
        shares.set(q, (shares.get(q) ?? 0) + 1)
        free.set(queue.key, freeOf(queue) - 1)
        scope.turns.set(g, (start + j + 1) % queues.length)
        break
      }
    }
    return shares
  }

  #start(lease: Lease, key: string, egress: Egress | null): void {
    this.#take(key, 1)
    const p = this.#attempt(lease, egress)
      .catch((err: unknown) => this.#schedulerFailed('attempt', err))
      .finally(() => {
        this.#inflight.delete(p)
        this.#take(key, -1)
        egress?.shaper.release(lease.item)
        this.kick(lease.item.destination)
      })
    this.#inflight.add(p)
  }

  /** Runs one attempt of a leased item; resolves when its outcome is recorded. */
  async #attempt(lease: Lease, egress: Egress | null): Promise<void> {
    const item = lease.item
    const attempt: DeliveryAttempt = { item, attempt: item.attempts + 1, startedAt: this.#now }
    const log = this.#o.log.child({
      queue_id: item.id,
      trace_id: item.traceId,
      ...(item.origin.txn && { txn_id: item.origin.txn }),
      origin: 'outbound',
    })
    this.counts.attempts++
    this.#tallies.set(attempt, {
      results: { delivered: 0, bounced: 0, deferred: 0, delayed: 0 },
      failures: { bounced: {}, deferred: {} },
      mx: null,
    })
    if (startChannel.hasSubscribers) {
      startChannel.publish({
        queue: item.id,
        attempt: attempt.attempt,
        destination: item.destination,
        traceId: item.traceId,
        txn: item.origin.txn,
      })
    }
    // AbortSignal.timeout() would keep its timer and signals alive for 0.9 × lease (9 minutes by default) after the
    // attempt ends: at a few hundred attempts a second, tens of MB per process.
    const deadline = new AbortController()
    const timer = setTimeout(
      () => deadline.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      this.#o.settings().leaseMs * 0.9,
    )
    timer.unref()
    const signal = AbortSignal.any([this.#abort.signal, deadline.signal])
    try {
      await this.#run(lease, attempt, log, signal, egress)
      this.#crashes.delete(item.id)
    } catch (err) {
      if (err instanceof UnrecordedOutcome)
        log.error(
          `outcome of attempt ${attempt.attempt} not recorded; the lease expires into a deferral`,
          err.cause as Error,
        )
      else await this.#crashed(lease, attempt, log, err)
    } finally {
      clearTimeout(timer)
    }
    const tally = this.#tallies.get(attempt) as {
      results: AttemptResults
      failures: AttemptFailures
      mx: string | null
    }
    if (endChannel.hasSubscribers)
      endChannel.publish({
        queue: item.id,
        attempt: attempt.attempt,
        traceId: item.traceId,
        provider: providerOf(item.destination.domain, tally.mx),
        durationMs: this.#now - attempt.startedAt,
        queuedMs: this.#now - item.queuedAt,
        results: tally.results,
        failures: tally.failures,
      })
  }

  async #crashed(lease: Lease, attempt: DeliveryAttempt, log: Logger, err: unknown): Promise<void> {
    const item = lease.item
    this.counts.crashed++
    const crashes = (this.#crashes.get(item.id) ?? 0) + 1
    this.#crashes.set(item.id, crashes)
    log.error(`delivery attempt ${attempt.attempt} crashed`, err instanceof Error ? err : new Error(String(err)))
    const reply = localReply(451, '4.3.0', 'internal error during delivery')
    const category = this.#categoryOf(reply)
    const rcpts = item.rcpts.filter(isPending)
    try {
      const s = this.#o.settings()
      const next = this.#now + (s.retryScheduleMs[Math.min(attempt.attempt, s.retryScheduleMs.length) - 1] ?? 60_000)
      const updated = item.rcpts.map((r) =>
        isPending(r) ? { ...r, status: 'deferred' as const, lastReply: reply, category } : r,
      )
      await this.#o.store.defer(lease, next, updated)
      const ended = rcpts.map((rcpt) => ({ rcpt, outcome: 'deferred' as const, reply, category }))
      this.#terminal(attempt, 'deferred', rcpts.length)
      this.#tallyFailures(attempt, 'deferred', ended)
      if (endedChannels.deferred.hasSubscribers) {
        const msg = { item, attempt: attempt.attempt, messageId: await this.#messageId(item), ip: null }
        this.#publishEnded('deferred', { ...msg, ...this.#path(item), nextAttemptAt: next }, ended, null)
      }
      void this.#o.kernel.decide('deferred', attempt, {
        delayMs: next - this.#now,
        error: reply.lines[0] as string,
        rcpts,
      })
      if (crashes >= s.quarantineAfterCrashes) {
        await this.#o.store.quarantine(item.id, `${crashes} delivery crashes: ${(err as Error)?.message ?? err}`)
        log.warn(`quarantined after ${crashes} crashes`)
        this.#crashes.delete(item.id)
      }
    } catch (err2) {
      // the store failed too: the lease expires and the store turns it into a deferral (QueueStore contract 3)
      log.error('could not record the crashed attempt', err2 instanceof Error ? err2 : new Error(String(err2)))
    }
  }

  #terminal(
    attempt: DeliveryAttempt,
    event: keyof AttemptResults,
    n: number,
    mx: string | null = null,
    recipients = n,
  ): void {
    if (n > 0) this.counts[event]++
    const tally = this.#tallies.get(attempt)
    if (tally) {
      tally.results[event] += recipients
      if (mx) tally.mx = mx
    }
  }

  #tallyFailures(attempt: DeliveryAttempt, event: keyof AttemptFailures, ended: readonly Ended[]): void {
    const by = this.#tallies.get(attempt)?.failures[event]
    if (!by) return
    for (const e of ended) if (e.category) by[e.category] = (by[e.category] ?? 0) + 1
  }

  /** The bounce category of a failed reply. */
  #categoryOf(reply: Reply): BounceCategory {
    return classifyReply(this.#o.bounceRules?.() ?? shippedBounceRules(), reply).category
  }

  async #run(
    lease: Lease,
    attempt: DeliveryAttempt,
    log: Logger,
    signal: AbortSignal,
    egress: Egress | null,
  ): Promise<void> {
    const { kernel } = this.#o
    const item = lease.item
    const pending = item.rcpts.filter(isPending)
    const all = (outcome: Outcome, reply: Reply): Ended[] => pending.map((rcpt) => ({ rcpt, outcome, reply }))

    // an operator's bounce: it fails before any plugin could still deliver it
    if (item.destination.lane === BOUNCE_LANE) {
      const reply = localReply(550, '5.3.0', item.destination.laneKey ?? 'Queuing declined')
      return this.#finish(lease, attempt, all('bounced', reply), null, log)
    }

    if (egress) {
      const held = await this.#reserve(egress, attempt, log, signal)
      if ('waitMs' in held) {
        return this.#delay(lease, attempt, held.waitMs, pending, log, `shaping (${held.reason} at ${egress.site.id})`)
      }
    }

    const sent = await kernel.decide('send_email', attempt)
    const sd = sent.decision
    if (sd?.action === 'accept') {
      const reply: Reply = { code: 250, lines: [`accepted by ${sent.decidedBy?.plugin ?? 'plugin'}`] }
      return this.#finish(lease, attempt, all('delivered', reply), null, log)
    }
    if (sd?.action === 'tempfail') {
      if (sd.retryAfter !== undefined) return this.#delay(lease, attempt, sd.retryAfter * 1000, pending, log)
      return this.#finish(lease, attempt, all('deferred', replyOf(sd)), null, log)
    }

    const settings = this.#o.settings()
    // a lane's hop is its owner's to choose, the smarthost included
    const route = await kernel.transform('route', attempt, viaRelay(item.destination, settings))
    const refused = route.decision
    if (refused?.action === 'reject' || refused?.action === 'tempfail') {
      log.info(`route refused ${item.destination.domain}: ${replyOf(refused).lines[0]}`)
      return this.#finish(
        lease,
        attempt,
        all(refused.action === 'reject' ? 'bounced' : 'deferred', replyOf(refused)),
        null,
        log,
      )
    }
    const dest = route.value
    const routed = await this.#route(attempt, dest, settings, log, signal)
    if ('failure' in routed) {
      log.info(`routing ${dest.domain} failed: ${routed.failure.reply.lines[0]}`)
      return this.#finish(
        lease,
        attempt,
        all(routed.failure.permanent ? 'bounced' : 'deferred', routed.failure.reply),
        null,
        log,
      )
    }

    const tls = await this.#policy(attempt, dest, routed, settings, signal)
    if ('failure' in tls)
      return this.#finish(
        lease,
        attempt,
        all(tls.failure.permanent ? 'bounced' : 'deferred', tls.failure.reply),
        null,
        log,
      )

    // an MX marked lmtp (a get_mx answer, an lmtp relay) is spoken to in LMTP, whatever the destination's transport
    const lmtp = dest.transport === 'smtp' && tls.hosts[0]?.lmtp === true
    const transportName = lmtp ? 'lmtp' : dest.transport
    const hosts = lmtp ? tls.hosts.filter((h) => h.lmtp) : tls.hosts
    const transport = this.#o.transports.get(transportName)
    if (!transport) {
      const reply = localReply(451, '4.3.5', `no outbound transport '${transportName}'`)
      return this.#finish(lease, attempt, all('deferred', reply), null, log)
    }
    const source = egress?.shaper.reservation(item)?.source
    const egressHosts = source?.address
      ? hosts.map((h) => (h.bindIp ? h : { ...h, bindIp: source.address as string }))
      : hosts
    const header = egress?.shaper.shaping.poolSelection.header
    let stored = await this.#o.store.body(item.id, signal)
    if (endedSubscribed()) {
      const watched = watchMessageId(stored)
      this.#heads.set(attempt, watched)
      stored = watched.body
    }
    const body = header ? stripHeader(stored, header) : stored
    const result = await transport.deliver(item, egressHosts, tls.policy, body, log, signal)
    const extra = result as Partial<{
      tlsAttempts: readonly TlsAttempt[]
      peerDsn: boolean
      tlsa: ReadonlyMap<string, readonly TlsaRecord[]>
    }>
    for (const a of extra.tlsAttempts ?? []) {
      const tlsa = a.policy === 'dane' ? extra.tlsa?.get(a.mx) : undefined
      const policy: TlsPolicy = tlsa ? { ...tls.policy, mode: 'dane', dane: { tlsa } } : tls.policy
      this.#o.tlsReports?.record({ domain: dest.domain, policy, attempt: a })
    }
    const ended: Ended[] = result.results.map((r) => {
      const host = (r as { host?: string }).host
      return { rcpt: r.rcpt, outcome: r.outcome, reply: r.reply, ...(host && { host }) }
    })
    return this.#finish(lease, attempt, ended, result.report, log, extra.peerDsn ?? false)
  }

  async #route(
    attempt: DeliveryAttempt,
    dest: Destination,
    settings: RunnerSettings,
    log: Logger,
    signal: AbortSignal,
  ): Promise<{ hosts: readonly MxHost[]; relay: boolean } | { failure: RouteFailure }> {
    if (dest.relay) {
      const auth = settings.relay?.host === dest.relay.host ? settings.relay.auth : undefined
      const host: MxHost = {
        exchange: dest.relay.host,
        priority: 0,
        port: dest.relay.port,
        lmtp: dest.transport === 'lmtp' || settings.relay?.lmtp === true,
        fromDns: false,
        ...(auth && { auth }),
      }
      return { hosts: [host], relay: true }
    }
    const provided = await this.#o.kernel.provide('get_mx', attempt, dest.domain)
    const pd = provided.decision
    if (pd?.action === 'reject' || pd?.action === 'tempfail') {
      return { failure: { permanent: pd.action === 'reject', reply: replyOf(pd) } }
    }
    if (provided.value?.length) return { hosts: provided.value, relay: false }
    // DNS may well name this host for a laned domain (an LMTP mailbox server's domain), or deliver a domain the owner
    // never meant to accept: a lane whose owner gave no hop, or was removed while its mail was queued, waits for it
    if (!routedByDns(dest.lane)) {
      log.warn(`lane ${dest.lane}: its owner gave no route for ${dest.domain}; deferred`)
      return { failure: { permanent: false, reply: localReply(451, '4.4.0', `no route from lane ${dest.lane}`) } }
    }
    const mx = await resolveMx(dest.domain, this.#o.dns, signal, this.#o.random)
    return mx.ok ? { hosts: mx.hosts, relay: false } : { failure: mx.failure }
  }

  async #policy(
    attempt: DeliveryAttempt,
    dest: Destination,
    routed: { hosts: readonly MxHost[]; relay: boolean },
    settings: RunnerSettings,
    signal: AbortSignal,
  ): Promise<{ policy: TlsPolicy; hosts: readonly MxHost[] } | { failure: RouteFailure }> {
    const item = attempt.item
    const requireTls = item.mailParams.REQUIRETLS !== undefined
    const fromDns = routed.hosts.some((h) => h.fromDns)
    const sts = fromDns && settings.tls.mtaSts && this.#o.sts ? await this.#o.sts.lookup(dest.domain, signal) : null
    if (sts?.failure) {
      this.#o.tlsReports?.record({
        domain: dest.domain,
        policy: null,
        attempt: { at: this.#now, mx: '', ip: '', policy: 'mta-sts', result: 'failure', failure: sts.failure },
      })
    }
    // only a recipient-side policy can be waived, so the header is read only when there is one
    const waived =
      sts?.policy && !requireTls
        ? tlsRequiredNo(await readHeaderBlock(await this.#o.store.body(item.id, signal)))
        : false
    const domainBase = basePolicy(dest.domain, settings.tls, sts?.policy ?? null, requireTls, waived)
    const base = item.tlsPolicy ? raiseTls(domainBase, 'required', item.tlsPolicy.source) : domainBase
    const policy = (await this.#o.kernel.transform('tls_policy', attempt, base)).value
    // RFC 8689 §4.2.1: the next hop's name must be authenticated by MTA-STS or DANE, or be a configured relay
    if (policy.requireTls && fromDns && !(policy.mode === 'mta-sts' && policy.mtaSts?.mode === 'enforce')) {
      return {
        failure: {
          permanent: true,
          reply: localReply(550, '5.7.30', `REQUIRETLS: ${dest.domain} has no MTA-STS policy to authenticate its MX`),
        },
      }
    }
    const filtered = filterMx(policy, routed.hosts)
    for (const mx of filtered.unlisted) {
      this.#o.tlsReports?.record({
        domain: dest.domain,
        policy,
        attempt: { at: this.#now, mx, ip: '', policy: policy.mode, result: 'failure', failure: 'validation-failure' },
      })
    }
    if (filtered.hosts.length === 0) {
      return {
        failure: {
          permanent: false,
          reply: localReply(451, '4.7.5', `MTA-STS: no MX of ${dest.domain} matches the policy`),
        },
      }
    }
    return { policy, hosts: filtered.hosts }
  }

  /**
   * Picks the item's egress pool (the default choice, then `select_egress`) and a source with room; the item's lease
   * no longer counts as held.
   */
  async #reserve(egress: Egress, attempt: DeliveryAttempt, log: Logger, signal: AbortSignal) {
    const item = attempt.item
    try {
      const name = egress.shaper.shaping.poolSelection.header
      const header =
        name && item.origin.auth !== null
          ? headerValue(await readHeaderBlock(await this.#o.store.body(item.id, signal)), name)
          : null
      const chosen = egress.shaper.pool(item, header)
      let pool = (await this.#o.kernel.transform('select_egress', attempt, chosen)).value
      if (!egress.shaper.shaping.pools.has(pool)) {
        log.warn(`select_egress named pool '${pool}', which the shaping rules do not define; using '${chosen}'`)
        pool = chosen
      }
      // the store holds the items bound to a suspended pool; one chosen here is put off the same way
      const held = await this.#poolSuspension(pool, signal)
      if (held) {
        const ms = held.until === null ? POOL_RECHECK_MS : Math.max(0, held.until - this.#now)
        return { waitMs: ms, reason: `suspended pool ${pool}` }
      }
      return egress.shaper.reserve(egress.site, item, pool)
    } finally {
      egress.shaper.hold(egress.site, -1)
    }
  }

  /** The pool's suspension, as the store said it at most POOL_SUSPENSION_TTL_MS ago. */
  async #poolSuspension(pool: string, signal: AbortSignal) {
    const now = this.#now
    let cached = this.#poolSuspensions.get(pool)
    if (!cached || now - cached.at >= POOL_SUSPENSION_TTL_MS) {
      cached = { at: now, held: await this.#o.store.suspension({ pool }, signal) }
      this.#poolSuspensions.set(pool, cached)
    }
    const { held } = cached
    return held?.until != null && held.until <= now ? null : held
  }

  async #delay(
    lease: Lease,
    attempt: DeliveryAttempt,
    ms: number,
    rcpts: readonly QueueRecipient[],
    log: Logger,
    by = 'send_email',
  ) {
    await this.#o.store.defer(lease, this.#now + ms, lease.item.rcpts)
    log.info(`delayed ${Math.round(ms / 1000)}s by ${by}`)
    this.#terminal(attempt, 'delayed', 1, null, rcpts.length)
    this.#o.kernel.observe('delayed', attempt, { retryAfterMs: ms, rcpts })
  }

  /**
   * Records the attempt: the `deferred` and `bounce` decide hooks run first (they may drop mail or its DSN), then DSNs
   * are enqueued, then the item's state, then `delivered` fires, so a crash in between can repeat a DSN or a hook but
   * never lose a DSN.
   */
  async #finish(
    lease: Lease,
    attempt: DeliveryAttempt,
    ended: readonly Ended[],
    report: DeliveryReport | null,
    log: Logger,
    peerDsn = false,
  ): Promise<void> {
    const item = lease.item
    const s = this.#o.settings()
    const now = this.#now
    // recipients of one attempt often share a reply (a refused connection, a refused MAIL FROM)
    const categories = new Map<Reply, BounceCategory>()
    const categoryOf = (reply: Reply) => {
      let c = categories.get(reply)
      if (c === undefined) {
        c = this.#categoryOf(reply)
        categories.set(reply, c)
      }
      return c
    }
    const failedOf = (outcome: Outcome): Ended[] =>
      ended.filter((e) => e.outcome === outcome).map((e) => ({ ...e, category: categoryOf(e.reply) }))
    let deferred = failedOf('deferred')
    let bounced = failedOf('bounced')
    const delivered = ended.filter((e) => e.outcome === 'delivered')
    let nextAt: number | null = null
    let deferInfo: DeferInfo | null = null
    let timedOut: Ended[] = []
    const failed = [deferred[0], bounced[0]].filter((e) => e !== undefined)
    if (failed.length) this.#o.shaper?.()?.observe(item, failed)
    if (deferred.length) {
      const first = (deferred[0] as Ended).reply
      const retry = retryClass((deferred[0] as Ended).category as BounceCategory, first)
      this.#adapt(item.destination, retry === 'backoff')
      nextAt = planRetry({
        attempt: attempt.attempt,
        retry,
        scheduleMs: s.retryScheduleMs,
        queuedAt: item.queuedAt,
        maxAgeMs: s.maxAgeMs,
        now,
        ...(this.#o.random && { random: this.#o.random }),
      }).nextAttemptAt
      if (nextAt === null) {
        log.info(`giving up after ${attempt.attempt} attempts: ${first.lines[0]}`)
        timedOut = deferred.map((e) => ({ ...e, outcome: 'bounced' as const, reply: expired(e.reply) }))
        bounced = [...bounced, ...timedOut]
        deferred = []
      } else {
        deferInfo = { delayMs: nextAt - now, error: first.lines.join(' '), rcpts: deferred.map((e) => e.rcpt) }
        const verdict = await this.#o.kernel.decide('deferred', attempt, deferInfo)
        const vd = verdict.decision
        if (vd?.action === 'discard') {
          log.info(`deferred recipients discarded by ${verdict.decidedBy?.plugin}`)
          bounced = [...bounced, ...deferred.map((e) => ({ ...e, outcome: 'bounced' as const, discarded: true }))]
          deferred = []
          nextAt = null
        } else if (vd?.action === 'tempfail' && vd.retryAfter !== undefined) {
          nextAt = now + vd.retryAfter * 1000
          deferInfo = { ...deferInfo, delayMs: nextAt - now }
        }
      }
    } else if (delivered.length) this.#adapt(item.destination, false)

    // the bounce hook runs before the DSN is queued, so it can suppress it (v3 bounce_respond)
    const real = bounced.filter((e) => !e.discarded)
    let suppressed = false
    if (real.length) {
      const verdict = await this.#o.kernel.decide(
        'bounce',
        attempt,
        (real[0] as Ended).reply,
        real.map((e) => e.rcpt),
      )
      if (verdict.decision?.action === 'discard') {
        log.info(`bounce message suppressed by ${verdict.decidedBy?.plugin}`)
        suppressed = true
      }
    }

    const delayNotice =
      s.delayNoticeMs > 0 && now - item.queuedAt >= s.delayNoticeMs
        ? deferred.filter((e) => e.rcpt.dsn?.action !== 'delayed' && notifies(e.rcpt, 'DELAY'))
        : []
    const byAddress = new Map<
      string,
      { status: QueueRecipient['status']; reply: Reply; category: BounceCategory | undefined; delayed?: boolean }
    >()
    for (const e of [...delivered, ...bounced, ...deferred]) {
      byAddress.set(e.rcpt.address.address, {
        status: e.outcome === 'delivered' ? 'delivered' : e.outcome === 'bounced' ? 'bounced' : 'deferred',
        reply: e.reply,
        category: e.category,
      })
    }
    for (const e of delayNotice) (byAddress.get(e.rcpt.address.address) as { delayed?: boolean }).delayed = true
    const rcpts = item.rcpts.map((r): QueueRecipient => {
      const o = byAddress.get(r.address.address)
      if (!o) return r
      const delayedDsn = o.delayed
        ? { dsn: { action: 'delayed' as const, status: (o.reply.enhanced ?? '4.0.0') as EnhancedStatus } }
        : {}
      return {
        ...r,
        status: o.status,
        attempts: r.attempts + 1,
        lastReply: o.reply,
        category: o.category,
        ...delayedDsn,
      }
    })

    await this.#notify(item, 'failed', suppressed ? [] : real.filter((e) => notifies(e.rcpt, 'FAILURE')), now)
    await this.#notify(item, 'delayed', delayNotice, now)
    if (!peerDsn)
      await this.#notify(
        item,
        'relayed',
        delivered.filter((e) => notifies(e.rcpt, 'SUCCESS')),
        now,
      )

    // read before `complete`, which removes the body
    const messageId = endedSubscribed() ? await this.#messageId(item, this.#heads.get(attempt)) : null
    await this.#record(lease, nextAt, rcpts, log)

    const k = this.#o.kernel
    const mx = report?.host ?? null
    if (endedSubscribed()) {
      const msg = { item, attempt: attempt.attempt, messageId, ip: report?.ip || null, ...this.#path(item) }
      this.#publishEnded('delivered', msg, delivered, mx)
      this.#publishEnded(
        'bounced',
        msg,
        bounced.filter((e) => !timedOut.includes(e)),
        mx,
      )
      this.#publishEnded('expired', msg, timedOut, mx)
      if (nextAt !== null) this.#publishEnded('deferred', { ...msg, nextAttemptAt: nextAt }, deferred, mx)
    }
    if (delivered.length) {
      this.#terminal(attempt, 'delivered', delivered.length, mx)
      log.info(`delivered ${delivered.length} recipient(s)${report ? ` to ${report.host}[${report.ip}]` : ''}`)
      k.observe('delivered', attempt, report ?? pluginReport(delivered, now - item.queuedAt))
    }
    if (real.length) {
      this.#terminal(attempt, 'bounced', real.length, mx)
      this.#tallyFailures(attempt, 'bounced', real)
      log.info(`bounced ${real.length} recipient(s): ${(real[0] as Ended).reply.lines[0]}`)
    }
    if (deferInfo && deferred.length) {
      this.#terminal(attempt, 'deferred', deferred.length, mx)
      this.#tallyFailures(attempt, 'deferred', deferred)
      log.info(
        `deferred ${deferred.length} recipient(s) for ${Math.round(deferInfo.delayMs / 1000)}s: ${deferInfo.error}`,
      )
    }
  }

  /**
   * Stores the outcome of an attempt that ran. A temporary store failure is tried again while the lease lasts and
   * never goes to the crash path, whose deferral would send again what the peer already took. An outcome left
   * unrecorded keeps its lease, which expires into a deferral as after a crash.
   */
  async #record(lease: Lease, nextAt: number | null, rcpts: QueueRecipient[], log: Logger): Promise<void> {
    for (let wait = RECORD_RETRY_MS; ; wait = Math.min(wait * 2, RECORD_RETRY_MAX_MS)) {
      try {
        if (nextAt !== null) await this.#o.store.defer(lease, nextAt, rcpts)
        else await this.#o.store.complete(lease, rcpts)
        return
      } catch (err) {
        const e = err as HarakaError<QueueErrorCode>
        const again = e.temporary === true && e.code !== 'QUEUE_LEASE_LOST' && !this.#abort.signal.aborted
        if (!again || this.#now + wait >= lease.expiresAt) throw new UnrecordedOutcome(e)
        log.warn(`recording the outcome failed, trying again in ${wait} ms: ${e.message}`)
        await new Promise((resolve) => setTimeout(resolve, wait))
      }
    }
  }

  /** From the body the attempt sent when its header block went by; else read again (an attempt that sent no data). */
  async #messageId(item: QueueItem, sent?: ReturnType<typeof watchMessageId>): Promise<string | null> {
    if (sent?.seen) return sent.messageId()
    try {
      return messageIdOf(await readHeaderBlock(await this.#o.store.body(item.id)))
    } catch (err) {
      // an unreadable body costs the event its Message-ID, never the attempt its record
      this.#o.log.warn(`Message-ID of ${item.id} unread: ${(err as Error).message}`)
      return null
    }
  }

  /** The MX site, egress source and pool the attempt was reserved under. */
  #path(item: QueueItem): { site: string | null; source: string | null; pool: string | null } {
    const r = this.#o.shaper?.()?.reservation(item)
    return { site: r?.site.id ?? null, source: r?.source.name ?? null, pool: r?.pool ?? null }
  }

  #publishEnded<N extends keyof typeof endedChannels>(
    name: N,
    msg: Omit<OutboundChannels[`haraka:delivery:${N}`], 'recipients'>,
    ended: readonly Ended[],
    mx: string | null,
  ): void {
    if (ended.length === 0) return
    const recipients = ended.map((e) => ({
      address: e.rcpt.address.address,
      reply: e.reply,
      host: e.host || mx || null,
      ...(e.category && { category: e.category }),
    }))
    endedChannels[name].publish({ ...msg, recipients })
  }

  /** Halves a destination's concurrency on a deferral that asks for a backoff; each success gives one back (slow start). */
  #adapt(d: Destination, throttled: boolean): void {
    const key = destKey(d)
    const cur = this.#limit(d)
    if (throttled) this.#limits.set(key, Math.max(1, Math.floor(cur / 2)))
    else if (this.#limits.has(key)) this.#limits.set(key, cur + 1)
  }

  #notify(item: QueueItem, action: DsnAction, ended: readonly Ended[], now: number): Promise<void> {
    const subjects = ended.map((e): DsnSubject => {
      const remote = !isLocal(e.reply) && e.host !== undefined
      return {
        rcpt: e.rcpt,
        reply: e.reply,
        ...(remote && { remoteMta: e.host }),
        // a local reason (a get_mx refusal, DNS, a connection failure) is the sender's only clue, so it is reported
        // too; without Remote-MTA it names no peer
        ...(!ok(e.reply) && { diagnostic: e.reply }),
      }
    })
    return queueDsn(this.#o, item, action, subjects, now)
  }

  /** Stops leasing (outbound.ini `enabled=false`); attempts in flight finish. `start` resumes. */
  stop(): void {
    this.#running = false
    this.#unsubscribe?.()
    this.#unsubscribe = null
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
  }

  /** Stops leasing, lets attempts finish until the deadline, then aborts the rest (they defer). */
  async drain(deadlineMs: number): Promise<void> {
    this.stop()
    const all = Promise.allSettled([...this.#inflight])
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, deadlineMs)
    })
    await Promise.race([all, late])
    clearTimeout(timer)
    this.#abort.abort()
    await Promise.allSettled([...this.#inflight])
  }
}

/** The destination with the smarthost (`[relay]`) for remote mail that has no relay of its own. */
export const viaRelay = (d: Destination, s: Pick<RunnerSettings, 'relay'>): Destination =>
  d.relay === null && d.class !== 'local' && routedByDns(d.lane) && s.relay
    ? { ...d, relay: { host: s.relay.host, port: s.relay.port } }
    : d

const expired = (last: Reply): Reply => ({
  code: 550,
  enhanced: '5.4.7',
  lines: [`delivery time expired; last error: ${last.code} ${last.lines.join(' ')}`],
})

const pluginReport = (delivered: readonly Ended[], delayMs: number): DeliveryReport => ({
  host: '',
  ip: '',
  response: (delivered[0] as Ended).reply,
  delayMs,
  port: 0,
  mode: 'plugin',
  delivered: delivered.map((e) => e.rcpt),
  secured: false,
  authenticated: false,
  tls: null,
})
