import { SendCounter } from './egress.ts'
import { ConnectionLoans, type LoanLimit } from './loans.ts'
import { parseSpan } from './rate.ts'
import { ACTIONS, type AutomationAction, type Limits, parseLimits, ShapingError } from './shaping.ts'

/** One reply that matched an automation rule on one egress path; workers report these to the coordinator. */
export interface ShapingEvent {
  readonly rule: string
  readonly action: AutomationAction
  readonly source: string
  readonly site: string
  readonly threshold: number
  readonly windowMs: number
  readonly durationMs: number
  readonly set: Limits
  /** The reply that matched, shortened. */
  readonly text: string
  /** When the attempt that got the reply started: one started before the rule's override does not count (`alreadyFired`). */
  readonly startedAt: number
}

/**
 * A temporary change to shaping, made when a rule fired; it ends at `expiresAt`. `throttle` and `suspend` are for one
 * path (source and site), `suspend_site` for every source at the site, `suspend_source` for the source at every site.
 */
export interface ShapingOverride {
  readonly id: string
  readonly rule: string
  readonly action: AutomationAction
  readonly source: string | null
  readonly site: string | null
  readonly set: Limits
  readonly reason: string
  readonly createdAt: number
  readonly expiresAt: number
  /** How often the rule fired in a row; each repeat doubles the duration, up to `MAX_ESCALATION` times it. */
  readonly triggers: number
}

/**
 * Where automation state lives. Workers report matches and receive the live overrides. One host: in the supervisor,
 * reached over the workers' IPC channel, or in the process itself without a supervisor. A cluster backend (shared by
 * every node's supervisor) implements the same interface.
 */
export interface ShapingBackend {
  report(event: ShapingEvent): void
  overrides(): readonly ShapingOverride[]
  /** Called with every override list published after this call. */
  subscribe(fn: (overrides: readonly ShapingOverride[]) => void): () => void
  /** Publishes an operator's override (`manualOverride`), replacing a live one with the same id. */
  set(override: ShapingOverride): Promise<void>
  /** Ends a live override now; false when none has that id. */
  clear(id: string): Promise<boolean>
  /** Takes up to `n` sends of a warm-up source from its caps, counted over every process sharing this backend. */
  warmup(request: WarmupRequest): Promise<WarmupGrant>
  /**
   * One connection of limits too small to give every worker a part (`ConnectionLoans`), shared by the processes of
   * this host; resolves with its repayment once lent. A backend for one process alone has none.
   */
  borrow?(limits: readonly LoanLimit[]): Promise<() => void>
  close(): void
}

/** A delivering process asking for sends of one source under its warm-up caps this UTC hour and day. */
export interface WarmupRequest {
  readonly source: string
  readonly perHour: number | null
  readonly perDay: number | null
  readonly n: number
}

export interface WarmupGrant {
  /** Sends the asker may make; counted as made at once, so the caps hold whatever the asker does with them. */
  readonly granted: number
  /** When none were granted: ms until it is worth asking again. */
  readonly waitMs: number
  /** The source's sends counted this hour and day, the grant included; absent when the count is unknown. */
  readonly sent?: { readonly hour: number; readonly day: number }
}

const HOUR = 3_600_000
const DAY = 86_400_000

/** The UTC hour and day a warm-up count belongs to. */
export const warmupPeriods = (now: number) => ({ hour: Math.floor(now / HOUR), day: Math.floor(now / DAY) })

/** The grant for `request` when `sent` sends were counted this hour and day. */
export function warmupGrant(request: WarmupRequest, sent: { hour: number; day: number }, now: number): WarmupGrant {
  const left = Math.min(
    request.n,
    request.perHour === null ? Number.POSITIVE_INFINITY : request.perHour - sent.hour,
    request.perDay === null ? Number.POSITIVE_INFINITY : request.perDay - sent.day,
  )
  const granted = Math.max(0, left)
  const after = { hour: sent.hour + granted, day: sent.day + granted }
  if (granted > 0) return { granted, waitMs: 0, sent: after }
  const dayFull = request.perDay !== null && sent.day >= request.perDay
  return { granted, waitMs: dayFull ? DAY - (now % DAY) : HOUR - (now % HOUR), sent: after }
}

export const MAX_ESCALATION = 8
/** Distinct (rule, source, site) keys with matches being counted; the oldest key goes first. */
const MAX_KEYS = 10_000

const scope = (e: ShapingEvent) => ({
  source: e.action === 'suspend_site' ? null : e.source,
  site: e.action === 'suspend_source' ? null : e.site,
})

/** The key an event's matches are counted under, which is also the id of the override it fires. */
export function overrideId(e: ShapingEvent): string {
  const { source, site } = scope(e)
  return `${e.rule}|${source ?? '*'}|${site ?? '*'}`
}

/**
 * True when a match must not count towards firing `prev`'s rule again: while the override is live, and for replies of
 * attempts that started before it. A provider answers every attempt already in flight when it pushes back, so one
 * episode brings a burst of matches; counting them would fire the rule again and again and escalate it to the cap.
 */
export const alreadyFired = (e: ShapingEvent, prev: ShapingOverride | undefined, now: number): boolean =>
  prev !== undefined && (prev.expiresAt > now || e.startedAt < prev.createdAt)

/**
 * The override a rule firing at `now` publishes. A repeat soon after the last override ended (`alreadyFired` keeps
 * repeats while it is live out) means the path is still unwelcome: back off longer.
 */
export function fireOverride(e: ShapingEvent, prev: ShapingOverride | undefined, now: number): ShapingOverride {
  const triggers = prev && prev.expiresAt + e.durationMs > now ? prev.triggers + 1 : 1
  const durationMs = e.durationMs * Math.min(MAX_ESCALATION, 2 ** (triggers - 1))
  return {
    id: overrideId(e),
    rule: e.rule,
    action: e.action,
    ...scope(e),
    set: e.set,
    reason: e.text,
    createdAt: now,
    expiresAt: now + durationMs,
    triggers,
  }
}

/** An ended override is kept one duration longer, so a repeat in that time escalates. */
export const forgotten = (o: ShapingOverride, now: number): boolean => o.expiresAt + (o.expiresAt - o.createdAt) <= now

/** The `rule` of an override an operator made. */
export const MANUAL_RULE = 'admin'
export const MAX_MANUAL_MS = 30 * 86_400_000
const MAX_SITE = 1000
const MAX_REASON = 200
const SOURCE_NAME = /^[a-z0-9][a-z0-9_.-]*$/i
const CONTROL = /\p{Cc}/u

/** What an operator asks for: `POST /api/v1/outbound/shaping/overrides`. */
export interface OverrideRequest {
  readonly action: AutomationAction
  readonly source: string | null
  readonly site: string | null
  readonly set: Limits
  readonly durationMs: number
  readonly reason: string
}

/**
 * An override request from JSON: `{ action, source?, site?, duration: '15m' | ms, reason?, ...limits }`, the limits as
 * in a rules file (`max_message_rate: 100/m`). A path action needs a source and a site, `suspend_site` a site,
 * `suspend_source` a source.
 */
export function parseOverrideRequest(body: unknown): OverrideRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ShapingError([], 'expected an object')
  const { action, source, site, duration, reason, ...rest } = body as Record<string, unknown>
  if (!ACTIONS.includes(action as AutomationAction))
    throw new ShapingError(['action'], `expected one of ${ACTIONS.join(', ')}`)
  const a = action as AutomationAction
  const wantSource = a !== 'suspend_site'
  const wantSite = a !== 'suspend_source'
  if (wantSource && (typeof source !== 'string' || !SOURCE_NAME.test(source)))
    throw new ShapingError(['source'], 'expected a source name')
  if (
    wantSite &&
    (typeof site !== 'string' || site === '' || site.length > MAX_SITE || CONTROL.test(site) || site.includes(' '))
  )
    throw new ShapingError(['site'], 'expected a site id')
  const why = reason ?? ''
  if (typeof why !== 'string' || why.length > MAX_REASON || CONTROL.test(why))
    throw new ShapingError(['reason'], `expected text up to ${MAX_REASON} characters`)
  let durationMs: number
  try {
    durationMs = typeof duration === 'number' ? duration : parseSpan(String(duration))
  } catch {
    durationMs = Number.NaN
  }
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > MAX_MANUAL_MS)
    throw new ShapingError(['duration'], 'expected a duration up to 30 days')
  const set = parseLimits(rest, [])
  if (Object.keys(rest).length !== Object.keys(set).length) throw new ShapingError([], 'unknown key')
  if ((a === 'throttle') !== Object.keys(set).length > 0)
    throw new ShapingError(
      [],
      a === 'throttle' ? 'a throttle sets at least one limit' : 'limits apply to throttle only',
    )
  return {
    action: a,
    source: wantSource ? (source as string) : null,
    site: wantSite ? (site as string) : null,
    set,
    durationMs,
    reason: why,
  }
}

/** The override an operator's request publishes; one per action and scope, so a new one replaces the last. */
export function manualOverride(r: OverrideRequest, now: number): ShapingOverride {
  return {
    id: `${MANUAL_RULE}:${r.action}|${r.source ?? '*'}|${r.site ?? '*'}`,
    rule: MANUAL_RULE,
    action: r.action,
    source: r.source,
    site: r.site,
    set: r.set,
    reason: r.reason,
    createdAt: now,
    expiresAt: now + r.durationMs,
    triggers: 1,
  }
}

/** Counts matches per key in a sliding window and publishes overrides with a TTL; all in memory. */
export class MemoryShapingCoordinator implements ShapingBackend {
  readonly #now: () => number
  readonly #hits = new Map<string, number[]>()
  readonly #live = new Map<string, ShapingOverride>()
  readonly #subs = new Set<(o: readonly ShapingOverride[]) => void>()
  readonly #sent = new Map<string, SendCounter>()
  readonly #loans = new ConnectionLoans<null>()
  #loanId = 0
  #timer: NodeJS.Timeout | null = null

  constructor(now: () => number = Date.now) {
    this.#now = now
  }

  report(e: ShapingEvent): void {
    const now = this.#now()
    const id = overrideId(e)
    const prev = this.#live.get(id)
    if (alreadyFired(e, prev, now)) return
    const hits = (this.#hits.get(id) ?? []).filter((t) => t > now - e.windowMs)
    hits.push(now)
    this.#hits.delete(id)
    if (hits.length < e.threshold) {
      this.#hits.set(id, hits)
      while (this.#hits.size > MAX_KEYS) this.#hits.delete(this.#hits.keys().next().value as string)
      return
    }
    this.#live.set(id, fireOverride(e, prev, now))
    this.#publish()
  }

  overrides(): readonly ShapingOverride[] {
    const now = this.#now()
    return [...this.#live.values()].filter((o) => o.expiresAt > now)
  }

  subscribe(fn: (o: readonly ShapingOverride[]) => void): () => void {
    this.#subs.add(fn)
    return () => this.#subs.delete(fn)
  }

  async set(o: ShapingOverride): Promise<void> {
    this.#live.set(o.id, o)
    this.#publish()
  }

  async clear(id: string): Promise<boolean> {
    const live = (this.#live.get(id)?.expiresAt ?? 0) > this.#now()
    this.#live.delete(id)
    this.#hits.delete(id)
    this.#publish()
    return live
  }

  async warmup(request: WarmupRequest): Promise<WarmupGrant> {
    const now = this.#now()
    let counter = this.#sent.get(request.source)
    if (!counter) {
      counter = new SendCounter()
      this.#sent.set(request.source, counter)
    }
    const grant = warmupGrant(request, counter.counts(now), now)
    counter.add(now, grant.granted)
    return grant
  }

  /** Drops ended overrides (kept one duration longer, for escalation) and wakes at the next end. */
  #publish(): void {
    const now = this.#now()
    for (const [id, o] of this.#live) if (forgotten(o, now)) this.#live.delete(id)
    const live = this.overrides()
    for (const fn of this.#subs) fn(live)
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    const next = Math.min(...live.map((o) => o.expiresAt))
    if (Number.isFinite(next)) {
      this.#timer = setTimeout(() => this.#publish(), Math.max(0, next - now) + 1)
      this.#timer.unref()
    }
  }

  /** Loans to the processes that share this coordinator in-process (tests); the supervisor keeps its own. */
  borrow(limits: readonly LoanLimit[]): Promise<() => void> {
    const id = ++this.#loanId
    return new Promise((resolve) =>
      this.#loans.borrow(null, id, limits, () => resolve(() => this.#loans.repay(null, id))),
    )
  }

  close(): void {
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    this.#subs.clear()
  }
}

export const SHAPING_REPORT = 'haraka:shaping:report'
export const SHAPING_OVERRIDES = 'haraka:shaping:overrides'
export const SHAPING_WARMUP = 'haraka:shaping:warmup'
export const SHAPING_GRANT = 'haraka:shaping:grant'
export const SHAPING_SET = 'haraka:shaping:set'
export const SHAPING_CLEAR = 'haraka:shaping:clear'
export const SHAPING_BORROW = 'haraka:shaping:borrow'
export const SHAPING_LENT = 'haraka:shaping:lent'
export const SHAPING_REPAY = 'haraka:shaping:repay'

export interface ShapingChannel {
  send(msg: unknown): void
  on(event: 'message', fn: (msg: unknown) => void): void
  off(event: 'message', fn: (msg: unknown) => void): void
}

/** A supervised worker's backend: reports go to the supervisor, which runs the coordinator for every worker. */
export function ipcShapingBackend(
  channel: ShapingChannel = {
    send: (m) => process.send?.(m),
    on: (ev, fn) => void process.on(ev, fn),
    off: (ev, fn) => void process.off(ev, fn),
  },
): ShapingBackend {
  let live: readonly ShapingOverride[] = []
  const subs = new Set<(o: readonly ShapingOverride[]) => void>()
  const asked = new Map<number, (grant: WarmupGrant) => void>()
  const borrowing = new Map<number, (repay: () => void) => void>()
  let lastId = 0
  // an operator's change applies here at once, so the admin API that made it shows it; the supervisor's next list
  // (which every worker gets) replaces it
  const publish = (list: readonly ShapingOverride[]) => {
    live = list
    for (const fn of subs) fn(live)
  }
  const onMessage = (msg: unknown) => {
    const m = msg as { type?: unknown; overrides?: unknown; id?: unknown; grant?: unknown }
    if (m?.type === SHAPING_GRANT) {
      asked.get(m.id as number)?.(m.grant as WarmupGrant)
      asked.delete(m.id as number)
      return
    }
    if (m?.type === SHAPING_LENT) {
      const id = m.id as number
      borrowing.get(id)?.(() => channel.send({ type: SHAPING_REPAY, id }))
      borrowing.delete(id)
      return
    }
    if (m?.type !== SHAPING_OVERRIDES || !Array.isArray(m.overrides)) return
    publish(m.overrides as ShapingOverride[])
  }
  channel.on('message', onMessage)
  return {
    report: (event) => channel.send({ type: SHAPING_REPORT, event }),
    overrides: () => live,
    async set(override) {
      publish([...live.filter((o) => o.id !== override.id), override])
      channel.send({ type: SHAPING_SET, override })
    },
    async clear(id) {
      const had = live.some((o) => o.id === id)
      publish(live.filter((o) => o.id !== id))
      channel.send({ type: SHAPING_CLEAR, id })
      return had
    },
    subscribe(fn) {
      subs.add(fn)
      return () => subs.delete(fn)
    },
    warmup(request) {
      const id = ++lastId
      return new Promise((resolve) => {
        asked.set(id, resolve)
        channel.send({ type: SHAPING_WARMUP, id, request })
      })
    },
    borrow(limits) {
      const id = ++lastId
      return new Promise((resolve) => {
        borrowing.set(id, resolve)
        channel.send({ type: SHAPING_BORROW, id, limits })
      })
    },
    close() {
      channel.off('message', onMessage)
      subs.clear()
      for (const resolve of asked.values()) resolve({ granted: 0, waitMs: 0 })
      asked.clear()
      // the supervisor takes this worker's loans back when it exits
      for (const resolve of borrowing.values()) resolve(() => {})
      borrowing.clear()
    },
  }
}

/**
 * The supervisor's side: `message` handles a worker's report or warm-up request (answered through `reply`), `ready`
 * brings a new worker up to date, and every change goes to all workers through `broadcast`.
 */
export function shapingHub(coordinator: ShapingBackend, broadcast: (msg: unknown) => void) {
  const loans = new ConnectionLoans<(msg: unknown) => void>()
  const unsubscribe = coordinator.subscribe((overrides) => broadcast({ type: SHAPING_OVERRIDES, overrides }))
  return {
    /** True when `msg` was a shaping message: a report, a warm-up request (answered through `reply`), or an operator's change. */
    message(msg: unknown, reply: (msg: unknown) => void): boolean {
      const m = msg as {
        type?: unknown
        event?: unknown
        override?: unknown
        id?: unknown
        request?: unknown
        limits?: unknown
      }
      if (m?.type === SHAPING_REPORT && typeof m.event === 'object' && m.event !== null) {
        coordinator.report(m.event as ShapingEvent)
        return true
      }
      if (m?.type === SHAPING_BORROW && typeof m.id === 'number' && Array.isArray(m.limits)) {
        const id = m.id
        loans.borrow(reply, id, m.limits as LoanLimit[], () => reply({ type: SHAPING_LENT, id }))
        return true
      }
      if (m?.type === SHAPING_REPAY && typeof m.id === 'number') {
        loans.repay(reply, m.id)
        return true
      }
      if (m?.type === SHAPING_WARMUP && typeof m.request === 'object' && m.request !== null) {
        const id = m.id
        void coordinator.warmup(m.request as WarmupRequest).then((grant) => reply({ type: SHAPING_GRANT, id, grant }))
        return true
      }
      // a failed write is the backend's to log; the worker that asked already answered its operator
      if (m?.type === SHAPING_SET && typeof m.override === 'object' && m.override !== null) {
        coordinator.set(m.override as ShapingOverride).catch(() => {})
        return true
      }
      if (m?.type === SHAPING_CLEAR && typeof m.id === 'string') {
        coordinator.clear(m.id).catch(() => {})
        return true
      }
      return false
    },
    ready(send: (msg: unknown) => void): void {
      send({ type: SHAPING_OVERRIDES, overrides: coordinator.overrides() })
    },
    /** A worker exited: the connections lent to it (`send` is the `reply` of its messages) come back. */
    gone(send: (msg: unknown) => void): void {
      loans.gone(send)
    },
    close(): void {
      unsubscribe()
      coordinator.close()
    },
  }
}
