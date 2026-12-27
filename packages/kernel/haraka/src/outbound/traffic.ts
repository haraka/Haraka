import type { BounceCategory, Cancellable, Counter, DnsResolver, Gauge, Logger, Metrics, Reply } from '#core'
import type { QueueItem } from '#queue'
import { choosePool, WeightedRotation, warmupCaps, warmupStage } from './egress.ts'
import { formatRate, type Rate, slower, TokenBucket } from './rate.ts'
import {
  type EgressSource,
  type Limits,
  matchRule,
  isSiteMx,
  type PoolMember,
  pathLimits,
  replyText,
  type Shaping,
  siteAutomation,
} from './shaping.ts'
import { type Site, SiteResolver } from './site.ts'
import type { EgressShaping } from './transport.ts'
import { type ShapingBackend, type ShapingOverride, warmupPeriods } from './tsa.ts'

export interface TrafficShaperOptions {
  readonly dns: DnsResolver
  readonly shaping: Shaping
  readonly backend: ShapingBackend
  readonly now?: () => number
  /**
   * Processes that deliver from this host's queue (smtp.ini `nodes`). Each enforces its share of every connection
   * and rate limit, so the host as a whole keeps to the configured numbers.
   */
  readonly workers?: number
  /** This process's number among `workers`, from 1 (`HARAKA_WORKER`). */
  readonly worker?: number
  /**
   * Every worker may lease every item and hears when one is ready (the SQLite queue): a site's limits go to as few
   * workers as hold MIN_WORKER_CONNECTIONS each. Unset: every worker gets a part (the file queue's workers each deliver
   * only their own items).
   */
  readonly sharedQueue?: boolean
  readonly metrics?: Metrics
  readonly log: Logger
}

/** The egress path an attempt holds from `reserve` until `release`. */
export interface Reservation {
  readonly source: EgressSource
  readonly site: Site
  readonly pool: string
  readonly limits: Limits
  /** When the path was taken: the attempt's start, as far as shaping knows it. */
  readonly reservedAt: number
}

/** Warm-up sends of one source this process holds, granted by the backend. */
interface Allowance {
  /** The hour (with an hourly cap) or day of the grant; what is left lapses with it. */
  period: string
  left: number
  /** The backend granted none: not worth asking again before this. */
  until: number
  asking: boolean
  /** The source's sends over every process, as of the last grant. */
  sent: { hour: number; day: number }
}

interface PathState {
  active: number
  conn: TokenBucket | null
  msg: TokenBucket | null
  /**
   * Message tokens taken for attempts the runner holds room for (`hold`) and has not reserved yet. A bucket of a
   * small share bursts one token: left full while the store leases the items, it would lose the time of every lease.
   */
  granted: number
}

/** A connection lent to this process (`ConnectionLoans`): its limits are too small to give every worker a part. */
interface Loan {
  readonly site: string
  held: boolean
  /** Held LOAN_TERM_MS: it goes back once its connection is idle, and the worker asks again behind the others. */
  expired: boolean
  repay: (() => void) | null
  timer: NodeJS.Timeout | null
}

const LOAN_TERM_MS = 1000

/** No member of the pool has room now and none says when it will: try again after this. */
const BUSY_RETRY_MS = 1000
/**
 * Each process asks for 1/WARMUP_SHARE of a source's smallest warm-up cap at a time (at least 1, at most WARMUP_BLOCK):
 * grants are counted when made, so the caps always hold, and a period ending strands at most that much per process.
 */
const WARMUP_SHARE = 100
const WARMUP_BLOCK = 100
const MAX_IDLE_PATHS = 10_000

const periodOf = (caps: { perHour: number | null }, now: number) => {
  const { hour, day } = warmupPeriods(now)
  return caps.perHour === null ? `d${day}` : `h${hour}`
}

const pathKey = (source: string, site: string) => `${source}\0${site}`

/**
 * Fewest connections of a worker that delivers to a site, with a shared queue. With one, each lease waits for the
 * attempt before it, and a rate share whose burst is one token loses every delay of the worker's loop.
 */
const MIN_WORKER_CONNECTIONS = 4

/** A site's place in the order of the workers, so that the sites a host serves start at different workers. */
function siteOffset(site: string): number {
  let h = 0
  for (let i = 0; i < site.length; i++) h = (h * 31 + site.charCodeAt(i)) >>> 0
  return h
}
const lower = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b)

function under(base: Limits, cap: Limits): Limits {
  const rate = (a: Rate | undefined, b: Rate | undefined) => slower(a ?? null, b ?? null) ?? undefined
  const out = {
    maxConnections: lower(base.maxConnections, cap.maxConnections),
    maxSiteConnections: lower(base.maxSiteConnections, cap.maxSiteConnections),
    maxConnectionRate: rate(base.maxConnectionRate, cap.maxConnectionRate),
    maxMessageRate: rate(base.maxMessageRate, cap.maxMessageRate),
    maxDeliveriesPerConnection: lower(base.maxDeliveriesPerConnection, cap.maxDeliveriesPerConnection),
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as Limits
}

const shown = (l: Limits) => ({
  ...l,
  ...(l.maxConnectionRate && { maxConnectionRate: formatRate(l.maxConnectionRate) }),
  ...(l.maxMessageRate && { maxMessageRate: formatRate(l.maxMessageRate) }),
})

const sleep = (ms: number, signal?: Cancellable) =>
  new Promise<void>((resolve, reject) => {
    const s = signal as AbortSignal | undefined
    const onAbort = () => {
      clearTimeout(timer)
      reject(s?.reason)
    }
    const timer = setTimeout(() => {
      s?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    s?.addEventListener('abort', onAbort, { once: true })
  })

/**
 * Shaping state of one delivering process: which (source, site) paths are busy, their token buckets, the live
 * overrides, and who waits for room. The runner asks `room` before it leases a destination's items (so it leases no
 * more than the site can take) and `reserve`s a path for each leased item; the transport asks `connect` before each
 * new connection.
 */
export class TrafficShaper implements EgressShaping {
  readonly sites: SiteResolver
  readonly #o: TrafficShaperOptions
  readonly #now: () => number
  readonly #workers: number
  readonly #worker: number
  #shaping: Shaping
  readonly #paths = new Map<string, PathState>()
  readonly #siteActive = new Map<string, number>()
  readonly #pending = new Map<string, number>()
  readonly #allowances = new Map<string, Allowance>()
  readonly #rotations = new Map<string, WeightedRotation>()
  readonly #byItem = new WeakMap<QueueItem, Reservation>()
  /** Per site, the destinations waiting for room, in arrival order, by the runner's key. */
  readonly #waiters = new Map<string, Map<string, () => void>>()
  readonly #timers = new Map<string, { at: number; timer: NodeJS.Timeout }>()
  /** By path. */
  readonly #loans = new Map<string, Loan>()
  #closed = false
  #overrides: readonly ShapingOverride[] = []
  #suspended = new Map<string, number>()
  #throttles = new Map<string, Limits>()
  readonly #unsubscribe: () => void
  readonly #delayed: Counter | undefined
  readonly #triggered: Counter | undefined
  readonly #live: Gauge | undefined
  readonly #bySource: Counter | undefined

  constructor(o: TrafficShaperOptions) {
    this.#o = o
    this.#now = o.now ?? Date.now
    this.#workers = Math.max(1, o.workers ?? 1)
    this.#worker = o.worker ?? 1
    this.#shaping = o.shaping
    this.sites = new SiteResolver({ dns: o.dns, shaping: () => this.#shaping, now: this.#now })
    this.sites.reset()
    this.#delayed = o.metrics?.counter(
      'outbound_shaping_delayed_total',
      'Attempts put off by traffic shaping, by why',
      ['reason'],
    )
    this.#triggered = o.metrics?.counter(
      'outbound_shaping_matches_total',
      'Replies that matched a shaping automation rule',
      ['action'],
    )
    this.#live = o.metrics?.gauge('outbound_shaping_overrides', 'Live shaping overrides', ['action'])
    this.#bySource = o.metrics?.counter('outbound_egress_attempts_total', 'Attempts per egress source', ['source'])
    this.#apply(o.backend.overrides())
    this.#unsubscribe = o.backend.subscribe((list) => this.#apply(list))
  }

  get shaping(): Shaping {
    return this.#shaping
  }

  /** New rules: sites are looked up again and every waiting destination is retried. */
  setShaping(shaping: Shaping): void {
    this.#shaping = shaping
    this.#rotations.clear()
    this.sites.reset()
    this.#wakeAll()
  }

  #apply(list: readonly ShapingOverride[]): void {
    this.#overrides = list
    const suspended = new Map<string, number>()
    const throttles = new Map<string, Limits>()
    const counts: Record<string, number> = { throttle: 0, suspend: 0, suspend_site: 0, suspend_source: 0 }
    for (const o of list) {
      counts[o.action] = (counts[o.action] ?? 0) + 1
      const key = `${o.source ?? '*'}\0${o.site ?? '*'}`
      if (o.action === 'throttle') {
        throttles.set(key, under(throttles.get(key) ?? {}, o.set))
        continue
      }
      suspended.set(key, Math.max(suspended.get(key) ?? 0, o.expiresAt))
    }
    this.#suspended = suspended
    this.#throttles = throttles
    for (const [action, n] of Object.entries(counts)) this.#live?.set(n, { action })
    this.#wakeAll()
  }

  /** The limits of one path for the whole host: the rules and a live throttle. */
  #hostLimits(site: Site, source: string): Limits {
    const l = pathLimits(this.#shaping, site.policy, source)
    const t = this.#throttles.get(pathKey(source, site.id))
    return t && this.#overrideLive(source, site.id, 'throttle', this.#now()) ? under(l, t) : l
  }

  /**
   * With the file queue each worker delivers only its own items, so every worker needs a part of every limit: one too
   * small for that is lent a connection at a time (`#borrow`).
   */
  #lent(n: number | undefined): boolean {
    return n !== undefined && !this.#o.sharedQueue && n < this.#workers
  }

  /** The limits of one path now: the rules, a live throttle, and this process's share. */
  limits(site: Site, source: string): Limits {
    const l = this.#hostLimits(site, source)
    if (this.#workers === 1) return l
    // the first `k` workers in the site's order split every limit of the site, so their parts add up to each limit
    // and a worker's parts of a path and of the site line up
    const conns = lower(l.maxConnections, l.maxSiteConnections)
    const k =
      conns === undefined || !this.#o.sharedQueue
        ? this.#workers
        : Math.min(this.#workers, Math.max(1, Math.floor(conns / MIN_WORKER_CONNECTIONS)))
    const at = (this.#worker - 1 + siteOffset(site.id)) % this.#workers
    const part = (n: number | undefined) =>
      n === undefined ? undefined : at < k ? Math.floor(n / k) + (at < n % k ? 1 : 0) : 0
    const held = (loan: Loan | undefined) => (loan?.held ? 1 : 0)
    const maxConnections = this.#lent(l.maxConnections)
      ? held(this.#loans.get(pathKey(source, site.id)))
      : part(l.maxConnections)
    const maxSiteConnections = this.#lent(l.maxSiteConnections)
      ? [...this.#loans.values()].filter((loan) => loan.site === site.id).reduce((n, loan) => n + held(loan), 0)
      : part(l.maxSiteConnections)
    // a worker's part of the rates follows its part of the connections: one that may open none holds no rate either
    const ratio = conns ? (lower(maxConnections, maxSiteConnections) as number) / conns : 1 / this.#workers
    const rate = (r: Rate | undefined) => r && { count: r.count * ratio, perMs: r.perMs }
    const out = {
      maxConnections,
      maxSiteConnections,
      maxConnectionRate: rate(l.maxConnectionRate),
      maxMessageRate: rate(l.maxMessageRate),
      maxDeliveriesPerConnection: l.maxDeliveriesPerConnection,
    }
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as Limits
  }

  #overrideLive(source: string, site: string, action: string, now: number): boolean {
    return this.#overrides.some(
      (o) => o.action === action && o.source === source && o.site === site && o.expiresAt > now,
    )
  }

  /**
   * Ms until `source` may send to `site` again: 0 now, Infinity when only a config change helps. `view`: for the admin
   * API, which reports a warm-up cap only once the backend has refused, and never asks for sends.
   */
  #blocked(source: EgressSource, site: string, now: number, view = false): { ms: number; reason: string } | null {
    if (!source.enabled) return { ms: Number.POSITIVE_INFINITY, reason: 'disabled' }
    let until = 0
    for (const key of [`${source.name}\0*`, `*\0${site}`, pathKey(source.name, site)]) {
      until = Math.max(until, this.#suspended.get(key) ?? 0)
    }
    if (until > now) return { ms: until - now, reason: 'suspended' }
    if (view) {
      const refused = this.#held(source, now)
      return refused?.left === 0 && refused.until > now ? { ms: refused.until - now, reason: 'warmup' } : null
    }
    const a = this.#allowance(source, now)
    if (a?.left === 0) return { ms: a.until > now ? a.until - now : BUSY_RETRY_MS, reason: 'warmup' }
    return null
  }

  /** What this process holds of `source`'s warm-up sends in the current period, without asking the backend. */
  #held(source: EgressSource, now: number): Allowance | null {
    const caps = warmupCaps(source, now)
    const a = this.#allowances.get(source.name)
    return caps && a?.period === periodOf(caps, now) ? a : null
  }

  /** The warm-up sends this process holds for `source`, asking the backend for more when none; null: no warm-up. */
  #allowance(source: EgressSource, now: number): Allowance | null {
    const caps = warmupCaps(source, now)
    if (!caps) return null
    const period = periodOf(caps, now)
    let a = this.#allowances.get(source.name)
    if (!a) {
      a = { period, left: 0, until: 0, asking: false, sent: { hour: 0, day: 0 } }
      this.#allowances.set(source.name, a)
    }
    if (a.period !== period) {
      a.period = period
      a.left = 0
    }
    if (a.left > 0 || a.asking || a.until > now) return a
    a.asking = true
    const smallest = Math.min(caps.perHour ?? Number.POSITIVE_INFINITY, caps.perDay ?? Number.POSITIVE_INFINITY)
    const n = Math.min(WARMUP_BLOCK, Math.max(1, Math.floor(smallest / (WARMUP_SHARE * this.#workers))))
    const held = a
    void this.#o.backend.warmup({ source: source.name, ...caps, n }).then((grant) => {
      held.asking = false
      if (grant.sent) held.sent = grant.sent
      if (grant.granted === 0) {
        held.until = this.#now() + grant.waitMs
        return
      }
      held.left += grant.granted
      this.#wakeAll()
    })
    return a
  }

  #path(source: string, site: string, l: Limits, now: number): PathState {
    const key = pathKey(source, site)
    let p = this.#paths.get(key)
    if (!p) {
      if (this.#paths.size >= MAX_IDLE_PATHS) this.#sweep(now)
      p = { active: 0, conn: null, msg: null, granted: 0 }
      this.#paths.set(key, p)
    }
    p.conn = bucket(p.conn, l.maxConnectionRate, now)
    p.msg = bucket(p.msg, l.maxMessageRate, now)
    return p
  }

  /** Forgets paths with nothing in flight and full buckets: they hold no state worth keeping. */
  #sweep(now: number): void {
    for (const [key, p] of this.#paths) {
      if (p.active === 0 && p.granted === 0 && (p.conn?.full(now) ?? true) && (p.msg?.full(now) ?? true))
        this.#paths.delete(key)
    }
  }

  #siteCap(site: Site): number {
    return this.limits(site, '').maxSiteConnections ?? Number.POSITIVE_INFINITY
  }

  /** Free room on one source's path: how many attempts may start, or how long until one may. */
  #free(source: EgressSource, site: Site, now: number): { n: number; ms: number; reason: string } {
    const blocked = this.#blocked(source, site.id, now)
    if (blocked) return { n: 0, ...blocked }
    this.#borrow(site, source.name)
    const l = this.limits(site, source.name)
    const p = this.#path(source.name, site.id, l, now)
    const free = Math.min(
      (l.maxConnections ?? Number.POSITIVE_INFINITY) - p.active,
      this.#allowance(source, now)?.left ?? Number.POSITIVE_INFINITY,
    )
    if (free <= 0) return { n: 0, ms: Number.POSITIVE_INFINITY, reason: 'connections' }
    if (!p.msg) return { n: free, ms: 0, reason: '' }
    const tokens = p.msg.available(now) + p.granted
    return tokens > 0
      ? { n: Math.min(free, tokens), ms: 0, reason: '' }
      : { n: 0, ms: p.msg.waitMs(now), reason: 'rate' }
  }

  /**
   * How many more attempts the site can take now, over every source (the pools of the items are known only once they
   * are leased), less those leased and not yet reserved; `waitMs` says when to ask again if none.
   */
  room(site: Site): { n: number; waitMs: number } {
    const now = this.#now()
    let n = 0
    let waitMs = Number.POSITIVE_INFINITY
    for (const source of this.#shaping.sources.values()) {
      const f = this.#free(source, site, now)
      n += f.n
      if (f.n === 0) waitMs = Math.min(waitMs, f.ms)
    }
    n = Math.min(n, this.#siteCap(site) - (this.#siteActive.get(site.id) ?? 0)) - (this.#pending.get(site.id) ?? 0)
    return n > 0 ? { n, waitMs: 0 } : { n: 0, waitMs }
  }

  /**
   * Counts attempts leased for `site` and not yet reserved (negative `n` takes them back). Room held takes its message
   * tokens now, so the buckets refill while the store leases; tokens of room no longer held go back.
   */
  hold(site: Site, n: number): void {
    const left = Math.max(0, (this.#pending.get(site.id) ?? 0) + n)
    if (left > 0) this.#pending.set(site.id, left)
    else this.#pending.delete(site.id)
    const now = this.#now()
    const paths = [...this.#shaping.sources.values()].flatMap((source) => {
      const p = this.#paths.get(pathKey(source.name, site.id))
      return p?.msg ? [{ source, p, msg: p.msg }] : []
    })
    let granted = paths.reduce((sum, { p }) => sum + p.granted, 0)
    for (const { source, p, msg } of paths) {
      for (; granted > left && p.granted > 0; granted--, p.granted--) msg.refund()
      const k = Math.min(left - granted, this.#free(source, site, now).n - p.granted)
      for (let i = 0; i < k; i++, granted++, p.granted++) msg.take(now)
    }
  }

  /** Picks the item's pool by the rules; `header` is the pool header's value when the rules name one. */
  pool(item: QueueItem, header: string | null): string {
    return choosePool(this.#shaping.poolSelection, this.#shaping.pools, item, header)
  }

  /** A source of `pool` with room at `site`, taken for `item`; else how long to put the item off. */
  reserve(site: Site, item: QueueItem, pool: string): Reservation | { waitMs: number; reason: string } {
    const now = this.#now()
    const members = this.#shaping.pools.get(pool) as readonly PoolMember[]
    let waitMs = Number.POSITIVE_INFINITY
    let reason = 'connections'
    const candidates = []
    if ((this.#siteActive.get(site.id) ?? 0) < this.#siteCap(site)) {
      for (const m of members) {
        const f = this.#free(this.#shaping.sources.get(m.source) as EgressSource, site, now)
        if (f.n > 0) candidates.push(m)
        else if (f.ms < waitMs) {
          waitMs = f.ms
          reason = f.reason
        }
      }
    }
    const name = this.#rotation(pool).pick(candidates)
    if (name === null) {
      this.#delayed?.inc({ reason })
      return { waitMs: Number.isFinite(waitMs) ? waitMs : BUSY_RETRY_MS, reason }
    }
    const source = this.#shaping.sources.get(name) as EgressSource
    const limits = this.limits(site, name)
    const p = this.#path(name, site.id, limits, now)
    if (p.granted > 0) p.granted--
    else p.msg?.take(now)
    p.active++
    this.#siteActive.set(site.id, (this.#siteActive.get(site.id) ?? 0) + 1)
    const warm = this.#allowance(source, now)
    if (warm) warm.left--
    this.#bySource?.inc({ source: name })
    const r: Reservation = { source, site, pool, limits, reservedAt: now }
    this.#byItem.set(item, r)
    return r
  }

  #rotation(pool: string): WeightedRotation {
    let r = this.#rotations.get(pool)
    if (!r) {
      r = new WeightedRotation()
      this.#rotations.set(pool, r)
    }
    return r
  }

  reservation(item: QueueItem): Reservation | undefined {
    return this.#byItem.get(item)
  }

  /** Ends the item's reservation and wakes whoever waits for its site. */
  release(item: QueueItem): void {
    const r = this.#byItem.get(item)
    if (!r) return
    this.#byItem.delete(item)
    const p = this.#paths.get(pathKey(r.source.name, r.site.id))
    if (p) p.active--
    this.#settleLoan(pathKey(r.source.name, r.site.id))
    const left = (this.#siteActive.get(r.site.id) ?? 1) - 1
    if (left > 0) this.#siteActive.set(r.site.id, left)
    else this.#siteActive.delete(r.site.id)
    this.#wake(r.site.id, false)
  }

  /** Waits for the item's path to allow one more new connection (`max_connection_rate`). */
  async connect(item: QueueItem, signal?: Cancellable): Promise<void> {
    const r = this.#byItem.get(item)
    const bucket = r && this.#paths.get(pathKey(r.source.name, r.site.id))?.conn
    if (!bucket) return
    for (;;) {
      const now = this.#now()
      if (bucket.take(now)) return
      this.#delayed?.inc({ reason: 'connection_rate' })
      await sleep(bucket.waitMs(now), signal)
    }
  }

  /** Transactions per connection on the item's path; undefined: the pool's own limit. */
  maxMessages(item: QueueItem): number | undefined {
    return this.#byItem.get(item)?.limits.maxDeliveriesPerConnection
  }

  /** The EHLO name of the source that has `address`. */
  ehlo(address: string | undefined): string | undefined {
    if (!address) return undefined
    for (const s of this.#shaping.sources.values()) if (s.address === address && s.ehlo) return s.ehlo
    return undefined
  }

  /**
   * Matches the failed replies of an attempt, with their bounce categories and the MX host that gave each, against the
   * site's automation rules. Whoever runs a recipient domain's MX writes its replies: on a provider site only the
   * provider's own hosts count (a domain may list a provider's host beside its own), and elsewhere a rule acts on this
   * site alone, so `suspend_source` becomes `suspend` of the path.
   */
  observe(
    item: QueueItem,
    failures: readonly { readonly reply: Reply; readonly category?: BounceCategory; readonly host?: string }[],
  ): void {
    const r = this.#byItem.get(item)
    if (!r) return
    const { provider } = r.site
    const rules = siteAutomation(this.#shaping, r.site.policy)
    for (const { reply, category, host } of failures) {
      if (provider && !(host && isSiteMx(provider, host))) continue
      const text = replyText(reply)
      const rule = matchRule(rules, text, category)
      if (!rule) continue
      const action = !provider && rule.action === 'suspend_source' ? 'suspend' : rule.action
      this.#triggered?.inc({ action })
      this.#o.backend.report({
        rule: rule.id,
        action,
        source: r.source.name,
        site: r.site.id,
        threshold: rule.threshold,
        windowMs: rule.windowMs,
        durationMs: rule.durationMs,
        set: rule.set,
        text: text.slice(0, 200),
        startedAt: r.reservedAt,
      })
    }
  }

  /**
   * Calls `fn` once when the site may have room again: after a release or `waitMs` (the first waiter only), or on new
   * rules or overrides (every waiter). One entry per `key`, however often it waits.
   */
  wait(site: Site, key: string, fn: () => void, waitMs: number): void {
    let waiting = this.#waiters.get(site.id)
    if (!waiting) {
      waiting = new Map()
      this.#waiters.set(site.id, waiting)
    }
    waiting.set(key, fn)
    if (!Number.isFinite(waitMs)) return
    const at = this.#now() + waitMs
    const t = this.#timers.get(site.id)
    if (t && t.at <= at) return
    if (t) clearTimeout(t.timer)
    const timer = setTimeout(() => this.#wake(site.id, false), waitMs)
    timer.unref()
    this.#timers.set(site.id, { at, timer })
  }

  // waking one at a time keeps a release O(1) when thousands of domains of one site wait
  #wake(site: string, all: boolean): void {
    const t = this.#timers.get(site)
    if (t) clearTimeout(t.timer)
    this.#timers.delete(site)
    const waiting = this.#waiters.get(site)
    if (!waiting) return
    const fns = all ? [...waiting.values()] : [waiting.values().next().value as () => void]
    if (all) waiting.clear()
    else waiting.delete(waiting.keys().next().value as string)
    if (waiting.size === 0) this.#waiters.delete(site)
    for (const fn of fns) fn()
  }

  #wakeAll(): void {
    for (const site of [...this.#waiters.keys()]) this.#wake(site, true)
  }

  /** What the admin API shows: sources, pools, busy sites and live overrides. */
  snapshot() {
    const now = this.#now()
    const sites = new Map<string, { source: string; active: number }[]>()
    for (const [key, p] of this.#paths) {
      const [source, site] = key.split('\0') as [string, string]
      const list = sites.get(site) ?? []
      list.push({ source, active: p.active })
      sites.set(site, list)
    }
    const domains = this.sites.domains()
    const live = this.#overrides.filter((o) => o.expiresAt > now)
    return {
      workers: this.#workers,
      sources: [...this.#shaping.sources.values()].map((s) => {
        const held = this.#allowances.get(s.name)
        // the backend counts a grant as sent when made: what this process holds unused has not gone out
        const unused = held?.left ?? 0
        const sent = {
          hour: Math.max(0, (held?.sent.hour ?? 0) - unused),
          day: Math.max(0, (held?.sent.day ?? 0) - unused),
        }
        const stage = warmupStage(s, now)
        const left = (cap: number | null, n: number) => (cap === null ? null : Math.max(0, cap - n))
        const quarantine = live
          .filter((o) => o.action === 'suspend_source' && o.source === s.name)
          .toSorted((a, b) => b.expiresAt - a.expiresAt)[0]
        return {
          name: s.name,
          address: s.address,
          ehlo: s.ehlo,
          enabled: s.enabled,
          blocked: this.#blocked(s, '', now, true)?.reason ?? null,
          quarantined: quarantine
            ? { id: quarantine.id, rule: quarantine.rule, reason: quarantine.reason, until: quarantine.expiresAt }
            : null,
          warmup: stage,
          // over every process sharing the coordinator, as of this process's last grant
          sent,
          allowance: stage && { hour: left(stage.perHour, sent.hour), day: left(stage.perDay, sent.day) },
        }
      }),
      pools: Object.fromEntries(this.#shaping.pools),
      sites: [...sites].map(([site, paths]) => ({
        site,
        active: this.#siteActive.get(site) ?? 0,
        domains: (domains.get(site) ?? []).slice(0, 20),
        paths: paths.map((p) => ({
          ...p,
          limits: shown(this.limits({ id: site, policy: this.sites.policyOf(site) }, p.source)),
        })),
      })),
      overrides: live.map((o) => ({ ...o, set: shown(o.set) })),
    }
  }

  /** Asks for a connection of the limits of a path too small to give this worker a part, unless it has asked. */
  #borrow(site: Site, source: string): void {
    const key = pathKey(source, site.id)
    if (this.#workers === 1 || this.#loans.has(key) || !this.#o.backend.borrow) return
    const l = this.#hostLimits(site, source)
    const limits = [
      ...(this.#lent(l.maxConnections) ? [{ key: `path\0${key}`, size: l.maxConnections as number }] : []),
      ...(this.#lent(l.maxSiteConnections) ? [{ key: `site\0${site.id}`, size: l.maxSiteConnections as number }] : []),
    ]
    if (limits.length === 0) return
    const loan: Loan = { site: site.id, held: false, expired: false, repay: null, timer: null }
    this.#loans.set(key, loan)
    void this.#o.backend.borrow(limits).then((repay) => {
      if (this.#closed) return repay()
      loan.held = true
      loan.repay = repay
      loan.timer = setTimeout(() => {
        loan.expired = true
        this.#settleLoan(key)
      }, LOAN_TERM_MS)
      loan.timer.unref()
      this.#wake(site.id, true)
    })
  }

  /** Repays an expired loan whose connection is idle; whoever waits for its site asks again. */
  #settleLoan(key: string): void {
    const loan = this.#loans.get(key)
    if (!loan?.expired || (this.#paths.get(key)?.active ?? 0) > 0) return
    this.#loans.delete(key)
    loan.repay?.()
    this.#wake(loan.site, true)
  }

  close(): void {
    this.#closed = true
    for (const loan of this.#loans.values()) {
      if (loan.timer) clearTimeout(loan.timer)
      loan.repay?.()
    }
    this.#loans.clear()
    this.#unsubscribe()
    for (const t of this.#timers.values()) clearTimeout(t.timer)
    this.#timers.clear()
    this.#waiters.clear()
  }
}

function bucket(b: TokenBucket | null, rate: Rate | undefined, now: number): TokenBucket | null {
  if (!rate) return null
  if (!b) return new TokenBucket(rate, now)
  b.setRate(rate, now)
  return b
}
