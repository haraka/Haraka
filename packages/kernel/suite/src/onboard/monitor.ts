import { setTimeout as sleep } from 'node:timers/promises'
import type { Cancellable, Gauge, Logger } from 'haraka/core'
import type { CheckStatus, DoctorReport } from './doctor.ts'

export interface DnsMonitorOptions {
  /** The domains to check; a rejection skips the round and keeps the reports. */
  readonly domains: (signal: Cancellable) => Promise<readonly string[]>
  readonly check: (domain: string, signal: Cancellable) => Promise<DoctorReport>
  /** Milliseconds until something outside the report (a failed certificate order's retry) wants a look at the domain. */
  readonly recheck?: (domain: string) => number | undefined
  readonly now: () => number
  readonly intervalMs: number
  /** Each next check is the interval ± this fraction, and first checks spread over it. Default 0.1. */
  readonly jitter?: number
  readonly random?: () => number
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Where the latest reports are kept across restarts. */
  readonly persist?: {
    load(): Promise<readonly DoctorReport[]>
    save(reports: readonly DoctorReport[]): Promise<void>
  }
  /** `haraka_dns_checks{status}`: checks in the latest reports by status, no domain label. */
  readonly gauge?: Gauge
  readonly log?: Pick<Logger, 'info' | 'warn'>
}

const STATUSES: readonly CheckStatus[] = ['ok', 'missing', 'wrong', 'warn', 'error']
const FAILING = new Set<CheckStatus>(['missing', 'wrong', 'error'])

const sleepFor = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }).catch(() => {})

/** Runs the DNS doctor for every hosted domain on a schedule and keeps each domain's latest report. */
export class DnsMonitor {
  readonly #o: DnsMonitorOptions
  readonly #reports = new Map<string, DoctorReport>()
  readonly #due = new Map<string, number>()

  constructor(o: DnsMonitorOptions) {
    this.#o = o
  }

  #random(): number {
    return (this.#o.random ?? Math.random)()
  }

  #next(): number {
    const jitter = this.#o.jitter ?? 0.1
    return this.#o.now() + this.#o.intervalMs * (1 - jitter + 2 * jitter * this.#random())
  }

  latest(domain: string): DoctorReport | null {
    return this.#reports.get(domain) ?? null
  }

  reports(): DoctorReport[] {
    return [...this.#reports.values()]
  }

  async load(): Promise<void> {
    // a report saved before `pending` became `ok` + `propagation` has a status no page knows
    for (const r of (await this.#o.persist?.load()) ?? [])
      if (!r.checks.some((c) => (c.status as string) === 'pending')) this.#reports.set(r.domain, r)
    this.#count()
  }

  #count(): void {
    const counts = new Map<CheckStatus, number>(STATUSES.map((s) => [s, 0]))
    for (const r of this.#reports.values())
      for (const c of r.checks) counts.set(c.status, (counts.get(c.status) ?? 0) + 1)
    for (const [status, n] of counts) this.#o.gauge?.set(n, { status })
  }

  /**
   * Keeps `report` as the domain's latest and schedules its next check: after `recheckInMs` (a publish: the answers
   * change once resolvers' cached copies expire, one TTL), else one interval; sooner when records are not yet visible
   * to independent resolvers, once the negative answers cached before the publish have expired.
   */
  async record(report: DoctorReport, recheckInMs?: number): Promise<void> {
    this.#keep(report, recheckInMs)
    await this.#persist()
  }

  #keep(report: DoctorReport, recheckInMs?: number): void {
    const before = this.#reports.get(report.domain)
    this.#reports.set(report.domain, report)
    const cacheMs = report.negativeTtl === undefined ? Infinity : report.negativeTtl * 1000
    const recheck = Math.min(recheckInMs ?? Infinity, cacheMs, this.#o.recheck?.(report.domain) ?? Infinity)
    this.#due.set(report.domain, Number.isFinite(recheck) ? this.#o.now() + recheck : this.#next())
    const required = (r: DoctorReport | undefined, s: (c: CheckStatus) => boolean) =>
      r?.checks.filter((c) => c.required && s(c.status)) ?? []
    const failing = required(report, (s) => FAILING.has(s))
    const unseen = (r: DoctorReport | undefined) =>
      r?.checks.filter((c) => c.required && c.visible === false && c.propagation) ?? []
    const waiting = unseen(report)
    const n = (k: number, what: string) => `${k} required DNS ${what}${k === 1 ? '' : 's'}`
    if (failing.length && !required(before, (s) => FAILING.has(s)).length)
      this.#o.log?.warn(
        `dns: ${report.domain}: ${n(failing.length, 'check')} failing (${failing.map((c) => c.id).join(', ')})`,
      )
    else if (!failing.length && waiting.length && !unseen(before).length)
      this.#o.log?.info(
        `dns: ${report.domain}: ${n(waiting.length, 'record')} right on the name servers, not yet seen by an independent resolver (up to ${Math.ceil(cacheMs / 60_000)} minutes): ${waiting.map((c) => c.id).join(', ')}`,
      )
    else if (report.ok && before?.ok === false)
      this.#o.log?.info(`dns: ${report.domain}: every required DNS check passes`)
  }

  async #persist(): Promise<void> {
    this.#count()
    await this.#o.persist?.save(this.reports())
  }

  /** Checks the domains that are due, one at a time; answers the time until the next is due. */
  async tick(signal: Cancellable): Promise<number> {
    const domains = new Set(await this.#o.domains(signal))
    // one save per round: each save writes every domain's report
    let changed = false
    for (const d of [...this.#reports.keys(), ...this.#due.keys()])
      if (!domains.has(d)) {
        changed = this.#reports.delete(d) || changed
        this.#due.delete(d)
      }
    // first checks land in the second half of the jitter window: the persisted reports cover a restart meanwhile
    const window = this.#o.intervalMs * (this.#o.jitter ?? 0.1)
    for (const d of domains)
      if (!this.#due.has(d)) this.#due.set(d, this.#o.now() + window * (0.5 + 0.5 * this.#random()))
    for (const [domain, due] of this.#due) {
      if (due > this.#o.now()) continue
      try {
        this.#keep(await this.#o.check(domain, signal))
        changed = true
      } catch (err) {
        this.#o.log?.warn(`dns: ${domain}: the DNS check failed: ${(err as Error).message}`)
        this.#due.set(domain, this.#next())
      }
    }
    if (changed) await this.#persist()
    const next = Math.min(...this.#due.values())
    return Number.isFinite(next) ? Math.max(next - this.#o.now(), 1000) : this.#o.intervalMs
  }

  /** One `tick`; a round whose domain list fails is retried one interval later. */
  round = (signal: Cancellable): Promise<number> =>
    this.tick(signal).catch((err: Error) => {
      this.#o.log?.warn(`dns: cannot list the domains to check: ${err.message}`)
      return this.#o.intervalMs
    })

  /** Rounds until `signal` aborts. */
  run(signal: AbortSignal): Promise<void> {
    return runChecks([this.round], signal, this.#o.wait)
  }
}

/** Runs each check's round in turn until `signal` aborts, sleeping until the soonest is due between rounds. */
export async function runChecks(
  rounds: readonly ((signal: Cancellable) => Promise<number>)[],
  signal: AbortSignal,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = sleepFor,
): Promise<void> {
  while (!signal.aborted) {
    let ms = Number.POSITIVE_INFINITY
    for (const round of rounds) ms = Math.min(ms, await round(signal))
    await wait(ms, signal)
  }
}
