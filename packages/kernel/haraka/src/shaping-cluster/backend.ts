import { createLogger, type Logger } from '#core'
import {
  type ShapingBackend,
  type ShapingEvent,
  type ShapingOverride,
  type WarmupGrant,
  type WarmupRequest,
  warmupGrant,
} from '#outbound'

/**
 * How long a warm-up count is kept past the end of its period. Each host computes the period from its own clock, so a
 * host whose clock runs ahead must not delete (or expire) a count another host still adds to: that host would start
 * the period again from zero and could send another full cap.
 */
export const WARMUP_SKEW_MS = 3_600_000

/** Where a cluster keeps its shaping state: matches counted per override id, the overrides, and warm-up sends. */
export interface ShapingStore {
  /** Counts one match at `now`; when its rule fires, writes the override (`fireOverride`) and resolves true. */
  report(event: ShapingEvent, now: number): Promise<boolean>
  /** Writes an operator's override, replacing the one with its id. */
  set(override: ShapingOverride): Promise<void>
  /** Deletes an override and the matches counted towards it; the override deleted, if there was one. */
  clear(id: string): Promise<ShapingOverride | null>
  /**
   * Adds the sends `warmupGrant(request, counts, now)` grants to the source's counts for the UTC hour and day of `now`,
   * in one atomic step; resolves with the counts before.
   */
  warmup(request: WarmupRequest, now: number): Promise<{ hour: number; day: number }>
  /** Every stored override, ended ones included; deletes those `forgotten` at `now`. */
  poll(now: number): Promise<ShapingOverride[]>
  /** Closes the connections; called once the reports in flight are written. */
  end(): Promise<void>
}

export interface ClusterShapingOptions {
  /** How often the live overrides are read (default 1 s): how long another host's backoff takes to arrive here. */
  readonly pollMs?: number
  readonly now?: () => number
  readonly log?: Logger
}

const ignore = () => {}

/**
 * The shaping coordinator for a cluster: every host's supervisor (or single process) reports matches into a shared
 * store and reads the live overrides back, so a provider throttling one host's IPs slows the whole cluster.
 *
 * Overrides are read by polling (`pollMs`): the store holds a handful of them, so a poll is cheap, and it needs no
 * push channel. A host that cannot reach the store keeps its last overrides until they end, and its reports are
 * logged and dropped.
 */
export class ClusterShapingBackend implements ShapingBackend {
  /**
   * Resolves once the store answered the first read; rejects when it is unreachable then, and the backend keeps
   * trying.
   */
  readonly ready: Promise<void>
  readonly #store: ShapingStore
  readonly #now: () => number
  readonly #pollMs: number
  readonly #log: Logger
  readonly #subs = new Set<(o: readonly ShapingOverride[]) => void>()
  readonly #pending = new Set<Promise<void>>()
  #live: readonly ShapingOverride[] = []
  #shown = '[]'
  #timer: NodeJS.Timeout | undefined
  #closed = false
  #ended: Promise<void> = Promise.resolve()
  #polling: Promise<void> | null = null

  constructor(store: ShapingStore, options: ClusterShapingOptions = {}) {
    this.#store = store
    this.#now = options.now ?? Date.now
    this.#pollMs = options.pollMs ?? 1000
    this.#log = (options.log ?? createLogger({ sinks: [] }, { scope: 'boot' })).child({ origin: 'shaping' })
    this.ready = this.#poll()
    this.ready.catch(ignore)
    this.#timer = setInterval(() => {
      // a slow store gets one read at a time, never a pile of them
      if (this.#polling === null) this.#track(this.#poll())
    }, this.#pollMs)
    this.#timer.unref()
  }

  #poll(): Promise<void> {
    const p = this.#refresh().finally(() => {
      this.#polling = null
    })
    this.#polling = p
    return p
  }

  #track(p: Promise<void>): void {
    const run = p.catch((err: unknown) => this.#log.warn(`shaping database: ${(err as Error).message}`))
    this.#pending.add(run)
    void run.finally(() => this.#pending.delete(run))
  }

  report(e: ShapingEvent): void {
    if (this.#closed) return
    this.#track(this.#store.report(e, this.#now()).then((fired) => (fired ? this.#refresh() : undefined)))
  }

  async set(override: ShapingOverride): Promise<void> {
    await this.#operator(this.#store.set(override))
  }

  async clear(id: string): Promise<boolean> {
    const gone = await this.#operator(this.#store.clear(id))
    return (gone?.expiresAt ?? 0) > this.#now()
  }

  /** An operator's change shows here at once; a failure is logged, and the operator hears of it too. */
  async #operator<T>(change: Promise<T>): Promise<T> {
    try {
      const value = await change
      await this.#refresh()
      return value
    } catch (err) {
      this.#log.warn(`shaping database: ${(err as Error).message}`)
      throw err
    }
  }

  /** Reads the live overrides and tells subscribers when the list changed. */
  async #refresh(): Promise<void> {
    if (this.#closed) return
    const now = this.#now()
    const all = await this.#store.poll(now)
    const live = all.filter((o) => o.expiresAt > now).sort((a, b) => (a.id < b.id ? -1 : 1))
    const shown = JSON.stringify(live)
    this.#live = live
    if (shown === this.#shown || this.#closed) return
    this.#shown = shown
    for (const fn of this.#subs) fn(live)
  }

  /** A store that cannot be reached grants nothing until it answers again: a warm-up cap must never be exceeded. */
  async warmup(request: WarmupRequest): Promise<WarmupGrant> {
    const now = this.#now()
    const none = { granted: 0, waitMs: this.#pollMs }
    if (this.#closed) return none
    const counted = this.#store.warmup(request, now)
    // `ended` waits for it, so the connections close after it
    this.#track(counted.then(ignore))
    return counted.then((before) => warmupGrant(request, before, now)).catch(() => none)
  }

  overrides(): readonly ShapingOverride[] {
    const now = this.#now()
    return this.#live.filter((o) => o.expiresAt > now)
  }

  subscribe(fn: (o: readonly ShapingOverride[]) => void): () => void {
    this.#subs.add(fn)
    return () => this.#subs.delete(fn)
  }

  /** Stops polling; `ended` resolves once the reports in flight are written and the connections are closed. */
  close(): void {
    if (this.#closed) return
    this.#closed = true
    clearInterval(this.#timer)
    this.#subs.clear()
    this.#ended = Promise.allSettled([this.ready, ...this.#pending]).then(() => this.#store.end())
  }

  get ended(): Promise<void> {
    return this.#ended
  }
}
