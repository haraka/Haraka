import type { OnboardText } from '#admin-ui/onboard-text'
import type { Cancellable, Logger } from 'haraka/core'
import { type Dnsbl, type DnsblVerdict, listsFor, type SendingAddresses } from './dnsbl.ts'

/** One address on one list, as the latest check left it. */
export interface DnsblResult {
  readonly address: string
  /** The list's zone. */
  readonly list: string
  readonly checkedAt: number
  /** From the latest answer that was not "could not check"; null before one. */
  readonly listed: boolean | null
  /** The answers of the current listing, and what they mean. */
  readonly answers: readonly string[]
  readonly meanings: readonly (string | null)[]
  /** When the current listing was first seen. */
  readonly listedSince: number | null
  /** Why the latest check could not tell; null when it could. */
  readonly unchecked: string | null
  /** `unchecked` as a message code; absent in state saved by an older version. */
  readonly uncheckedText?: OnboardText | null
}

export interface DnsblMute {
  readonly address: string
  readonly list: string
  readonly until: number
}

/** What is kept across restarts, beside the DNS reports. */
export interface DnsblState {
  readonly results: readonly DnsblResult[]
  readonly mutes: readonly DnsblMute[]
  /** `<address> <list>` of the listings the operators were mailed about and not yet told have ended. */
  readonly told: readonly string[]
}

/** A pair that became listed, or delisted, since the operators were last told. */
export interface DnsblChange {
  readonly address: string
  readonly list: string
  readonly listed: boolean
  readonly answers: readonly string[]
  readonly meanings: readonly (string | null)[]
  readonly delist: string | null
}

/** A pair on the page: `listed` from the latest definite answer, else the latest answer's status. */
export interface DnsblRow {
  readonly address: string
  readonly list: string
  readonly status: 'listed' | 'clean' | 'unknown'
  readonly answers: readonly string[]
  readonly meanings: readonly (string | null)[]
  /** Why the latest check could not tell; null when it could. */
  readonly unchecked: string | null
  readonly uncheckedText: OnboardText | null
  readonly checkedAt: number
  readonly listedSince: number | null
  readonly mutedUntil: number | null
  readonly delist: string | null
}

export interface DnsblView extends SendingAddresses {
  readonly lists: readonly Dnsbl[]
  readonly results: readonly DnsblRow[]
  /** The latest check of any address; null before the first. */
  readonly checkedAt: number | null
}

export interface DnsblMonitorOptions {
  /** The server's own sending addresses, as configured now. */
  readonly addresses: (signal: Cancellable) => Promise<SendingAddresses>
  readonly lists: () => readonly Dnsbl[]
  readonly lookup: (address: string, list: Dnsbl, signal: Cancellable) => Promise<DnsblVerdict>
  /** Mails the operators; a rejection leaves the changes to the next round. */
  readonly notify: (changes: readonly DnsblChange[], signal: Cancellable) => Promise<void>
  readonly now: () => number
  readonly intervalMs: number
  /** Each next check is the interval ± this fraction. Default 0.1. */
  readonly jitter?: number
  readonly random?: () => number
  /** "Check now" runs at most once per this long. Default one minute. */
  readonly manualGapMs?: number
  readonly persist?: {
    load(): Promise<DnsblState | null>
    save(state: DnsblState): Promise<void>
  }
  readonly log?: Pick<Logger, 'info' | 'warn'>
}

const keyOf = (address: string, list: string) => `${address} ${list}`
/** Addresses checked at once by "check now"; each asks every list at once. */
const MANUAL_PARALLEL = 4

type Verdicts = readonly (readonly [string, Dnsbl, DnsblVerdict])[]

/**
 * Checks the server's own sending addresses against the DNS blocklists, each address once per interval, and mails
 * the operators when a pair (address, list) becomes listed or delisted: once per change, never per check. A mute
 * hides a pair from the to-do count and the mails until it ends; the operators then hear of any change they missed.
 *
 * With `persist`, the saved state is the truth: every process serving the admin API reads it before each use, and
 * changes are written back under a lock, so a mute or a manual check in one process is seen by the one that
 * schedules the checks.
 */
export class DnsblMonitor {
  readonly #o: DnsblMonitorOptions
  readonly #results = new Map<string, DnsblResult>()
  readonly #mutes = new Map<string, DnsblMute>()
  readonly #told = new Set<string>()
  readonly #due = new Map<string, number>()
  #lock: Promise<unknown> = Promise.resolve()
  #manualAt: number | null = null
  #manualRun: Promise<void> | null = null

  constructor(o: DnsblMonitorOptions) {
    this.#o = o
  }

  #random(): number {
    return (this.#o.random ?? Math.random)()
  }

  #next(from: number): number {
    const jitter = this.#o.jitter ?? 0.1
    return from + this.#o.intervalMs * (1 - jitter + 2 * jitter * this.#random())
  }

  #muted(key: string, now: number): boolean {
    return (this.#mutes.get(key)?.until ?? 0) > now
  }

  /** Runs `fn` after every earlier one, on the state as saved. */
  #exclusive<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.#lock.then(async () => {
      await this.#load()
      return fn()
    })
    this.#lock = run.catch(() => {})
    return run
  }

  async #load(): Promise<void> {
    if (!this.#o.persist) return
    const state = await this.#o.persist.load()
    this.#results.clear()
    this.#mutes.clear()
    this.#told.clear()
    for (const r of state?.results ?? []) this.#results.set(keyOf(r.address, r.list), r)
    for (const m of state?.mutes ?? []) this.#mutes.set(keyOf(m.address, m.list), m)
    for (const k of state?.told ?? []) this.#told.add(k)
  }

  async #save(): Promise<void> {
    await this.#o.persist?.save({
      results: [...this.#results.values()],
      mutes: [...this.#mutes.values()],
      told: [...this.#told],
    })
  }

  /** Listed pairs the operators have not muted: the admin UI's red dot. */
  alerting(): Promise<DnsblResult[]> {
    return this.#exclusive(() => {
      const now = this.#o.now()
      return [...this.#results.values()].filter((r) => r.listed === true && !this.#muted(keyOf(r.address, r.list), now))
    })
  }

  async view(signal: Cancellable): Promise<DnsblView> {
    const sending = await this.#o.addresses(signal)
    const lists = this.#o.lists()
    return this.#exclusive(() => {
      const now = this.#o.now()
      const results: DnsblRow[] = []
      for (const address of sending.addresses)
        for (const list of listsFor(address, lists)) {
          const r = this.#results.get(keyOf(address, list.zone))
          if (!r) continue
          const until = this.#mutes.get(keyOf(address, list.zone))?.until ?? null
          results.push({
            address,
            list: list.zone,
            status: r.listed === null ? 'unknown' : r.listed ? 'listed' : 'clean',
            answers: r.answers,
            meanings: r.meanings,
            unchecked: r.unchecked,
            uncheckedText: r.uncheckedText ?? null,
            checkedAt: r.checkedAt,
            listedSince: r.listedSince,
            mutedUntil: until !== null && until > now ? until : null,
            delist: list.delist,
          })
        }
      const checkedAt = results.reduce<number | null>((latest, r) => Math.max(latest ?? 0, r.checkedAt), null)
      return { ...sending, lists, results, checkedAt }
    })
  }

  /** Mutes one pair for `ms`; false when that pair has not been checked. */
  mute(address: string, list: string, ms: number): Promise<boolean> {
    return this.#exclusive(async () => {
      const key = keyOf(address, list)
      if (!this.#results.has(key)) return false
      this.#mutes.set(key, { address, list, until: this.#o.now() + ms })
      await this.#save()
      return true
    })
  }

  unmute(address: string, list: string): Promise<boolean> {
    return this.#exclusive(async () => {
      const key = keyOf(address, list)
      const was = this.#muted(key, this.#o.now())
      this.#mutes.delete(key)
      if (was) await this.#save()
      return was
    })
  }

  async #ask(address: string, lists: readonly Dnsbl[], signal: Cancellable): Promise<Verdicts> {
    const asked = await Promise.all(
      listsFor(address, lists).map(async (l) => [address, l, await this.#o.lookup(address, l, signal)] as const),
    )
    this.#due.set(address, this.#next(this.#o.now()))
    return asked
  }

  #record(verdicts: Verdicts): void {
    const now = this.#o.now()
    for (const [address, list, v] of verdicts) {
      const key = keyOf(address, list.zone)
      const before = this.#results.get(key)
      const base = { address, list: list.zone, checkedAt: now }
      // "could not check" keeps the state, and the answers, of the latest definite answer
      if (v.status === 'unknown')
        this.#results.set(key, {
          ...base,
          listed: before?.listed ?? null,
          answers: before?.answers ?? [],
          meanings: before?.meanings ?? [],
          listedSince: before?.listedSince ?? null,
          unchecked: v.reason,
          uncheckedText: v.text,
        })
      else
        this.#results.set(key, {
          ...base,
          listed: v.status === 'listed',
          answers: v.status === 'listed' ? v.answers : [],
          meanings: v.status === 'listed' ? v.meanings : [],
          listedSince: v.status === 'listed' ? (before?.listedSince ?? now) : null,
          unchecked: null,
          uncheckedText: null,
        })
    }
  }

  /** Drops the pairs of addresses and lists no longer configured, and the ended mutes. */
  #prune(addresses: readonly string[], lists: readonly Dnsbl[]): void {
    const live = new Set(addresses.flatMap((a) => listsFor(a, lists).map((l) => keyOf(a, l.zone))))
    for (const key of this.#results.keys()) if (!live.has(key)) this.#results.delete(key)
    for (const key of this.#told) if (!live.has(key)) this.#told.delete(key)
    const now = this.#o.now()
    for (const [key, m] of this.#mutes) if (!live.has(key) || m.until <= now) this.#mutes.delete(key)
    for (const a of this.#due.keys()) if (!addresses.includes(a)) this.#due.delete(a)
  }

  /** Tells the operators of every pair whose state differs from what they were last told, unless muted. */
  async #alert(lists: readonly Dnsbl[], signal: Cancellable): Promise<void> {
    const now = this.#o.now()
    const changes: DnsblChange[] = []
    for (const [key, r] of this.#results) {
      if (r.listed === null || r.listed === this.#told.has(key) || this.#muted(key, now)) continue
      changes.push({
        address: r.address,
        list: r.list,
        listed: r.listed,
        answers: r.answers,
        meanings: r.meanings,
        delist: lists.find((l) => l.zone === r.list)?.delist ?? null,
      })
    }
    if (!changes.length) return
    try {
      await this.#o.notify(changes, signal)
    } catch (err) {
      this.#o.log?.warn(`dnsbl: cannot mail the operators: ${(err as Error).message}; trying again next round`)
      return
    }
    for (const c of changes) {
      const key = keyOf(c.address, c.list)
      if (c.listed) this.#told.add(key)
      else this.#told.delete(key)
      this.#o.log?.info(`dnsbl: ${c.address} ${c.listed ? 'is listed on' : 'is no longer listed on'} ${c.list}`)
    }
  }

  /** Records the answers, then mails and saves. */
  #commit(verdicts: Verdicts, all: SendingAddresses, lists: readonly Dnsbl[], signal: Cancellable): Promise<void> {
    return this.#exclusive(async () => {
      this.#record(verdicts)
      this.#prune(all.addresses, lists)
      await this.#alert(lists, signal)
      await this.#save()
    })
  }

  /** Checks the addresses that are due; answers the time until the next is due. */
  async tick(signal: Cancellable): Promise<number> {
    const all = await this.#o.addresses(signal)
    const lists = this.#o.lists()
    const last = await this.#exclusive(() => {
      const at = new Map<string, number>()
      for (const r of this.#results.values()) at.set(r.address, Math.max(at.get(r.address) ?? 0, r.checkedAt))
      return at
    })
    const now = this.#o.now()
    // first checks land in the second half of the jitter window, or one interval after the last check kept
    const window = this.#o.intervalMs * (this.#o.jitter ?? 0.1)
    for (const a of all.addresses) {
      if (this.#due.has(a)) continue
      const at = last.get(a)
      this.#due.set(a, at === undefined ? now + window * (0.5 + 0.5 * this.#random()) : this.#next(at))
    }
    const verdicts: Verdicts[] = []
    for (const a of all.addresses)
      if ((this.#due.get(a) as number) <= now) verdicts.push(await this.#ask(a, lists, signal))
    await this.#commit(verdicts.flat(), all, lists, signal)
    const next = all.addresses.reduce(
      (soonest, a) => Math.min(soonest, this.#due.get(a) as number),
      Number.POSITIVE_INFINITY,
    )
    return Number.isFinite(next) ? Math.max(next - this.#o.now(), 1000) : this.#o.intervalMs
  }

  /** One `tick`; a round whose addresses cannot be read is retried one interval later. */
  round = (signal: Cancellable): Promise<number> =>
    this.tick(signal).catch((err: Error) => {
      this.#o.log?.warn(`dnsbl: cannot check the sending addresses: ${err.message}`)
      return this.#o.intervalMs
    })

  /**
   * Checks every address now, unless the last manual check started under `manualGapMs` ago; a caller meanwhile waits
   * for it.
   */
  async checkNow(signal: Cancellable): Promise<{ ok: true } | { ok: false; retryAfterMs: number }> {
    if (this.#manualRun) {
      await this.#manualRun
      return { ok: true }
    }
    const now = this.#o.now()
    const gap = this.#o.manualGapMs ?? 60_000
    if (this.#manualAt !== null && now - this.#manualAt < gap)
      return { ok: false, retryAfterMs: this.#manualAt + gap - now }
    this.#manualAt = now
    this.#manualRun = this.#checkAll(signal)
    try {
      await this.#manualRun
    } finally {
      this.#manualRun = null
    }
    return { ok: true }
  }

  async #checkAll(signal: Cancellable): Promise<void> {
    const all = await this.#o.addresses(signal)
    const lists = this.#o.lists()
    const queue = [...all.addresses]
    const verdicts: Verdicts[] = []
    await Promise.all(
      Array.from({ length: Math.min(MANUAL_PARALLEL, queue.length) }, async () => {
        for (let a = queue.shift(); a !== undefined; a = queue.shift()) verdicts.push(await this.#ask(a, lists, signal))
      }),
    )
    await this.#commit(verdicts.flat(), all, lists, signal)
  }
}
