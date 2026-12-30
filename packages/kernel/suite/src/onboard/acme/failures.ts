import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { AcmeProblemError } from './client.ts'
import { writeAtomic } from './store.ts'

/** The next automatic attempt after a failure waits this long; each further failure within a day doubles it. */
export const RETRY_FAILED_MS = 15 * 60_000

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const MAX_BACKOFF_MS = 6 * HOUR_MS

export interface FailurePolicy {
  /** A name is not ordered again within the hour after this many failed orders (Let's Encrypt's limit is 5). */
  readonly maxPerHour: number
  readonly baseMs: number
}

/** What is kept of a name's failed orders, in `failures.json`. */
interface FailureRecord {
  /** When each failed order ended (ms), oldest first. */
  at: number[]
  error: string
  /** The ACME error name of the last failure (`dns`, `rateLimited`, …). */
  problem?: string
  /** The CA's own earliest time for a new attempt (ms), from Retry-After or the error text. */
  notBefore?: number
}

export interface AcmeFailure {
  /** When the last failed order ended (ms). */
  readonly at: number
  /** The CA's error as it came. */
  readonly error: string
  readonly problem?: string
  /** The earliest time (ms) the server orders these names again by itself. */
  readonly retryAt: number
  /** Before this time (ms) no order for the name is started at all: the hourly cap. */
  readonly capUntil: number
}

/** The error name of an ACME problem (`urn:ietf:params:acme:error:dns` → `dns`). */
export const problemOf = (err: unknown): string | undefined =>
  err instanceof AcmeProblemError ? err.type.slice(err.type.lastIndexOf(':') + 1) : undefined

/** Let's Encrypt's rate-limit text ends `retry after 2026-12-30 22:15:03 UTC`. */
const retryAfterText = (text: string): number | undefined => {
  const m = /retry after (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC/.exec(text)
  const ms = m ? Date.parse(`${m[1]}T${m[2]}Z`) : Number.NaN
  return Number.isNaN(ms) ? undefined : ms
}

function judge(rec: FailureRecord, now: number, policy: FailurePolicy): AcmeFailure | null {
  const recent = rec.at.filter((t) => now - t < DAY_MS)
  const last = recent.at(-1)
  if (last === undefined) return null
  const backoffUntil = last + Math.min(policy.baseMs * 2 ** (recent.length - 1), MAX_BACKOFF_MS)
  const hour = rec.at.filter((t) => now - t < HOUR_MS)
  const capUntil = hour.length >= policy.maxPerHour ? (hour[hour.length - policy.maxPerHour] as number) + HOUR_MS : 0
  return {
    at: last,
    error: rec.error,
    ...(rec.problem ? { problem: rec.problem } : {}),
    retryAt: Math.max(backoffUntil, capUntil, rec.notBefore ?? 0),
    capUntil,
  }
}

/**
 * The failed orders of each name, kept across restarts: two restarts in a minute must not start two orders, and
 * Let's Encrypt limits failed validations per name and hour.
 */
export class FailureLedger {
  readonly #file: string
  readonly #policy: FailurePolicy
  readonly #records = new Map<string, FailureRecord>()
  #writing: Promise<void> = Promise.resolve()

  constructor(dir: string, policy: FailurePolicy) {
    this.#file = path.join(dir, 'failures.json')
    this.#policy = policy
  }

  async load(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (text === null) return
    for (const [name, rec] of Object.entries(JSON.parse(text) as Record<string, FailureRecord>))
      this.#records.set(name, rec)
  }

  get(name: string, now: number): AcmeFailure | null {
    const rec = this.#records.get(name)
    return rec ? judge(rec, now, this.#policy) : null
  }

  /** A failed order for `names` that ended at `at`; `err` is its error. */
  add(names: readonly string[], err: unknown, at: number): Promise<void> {
    const error = err instanceof Error ? err.message : String(err)
    const problem = problemOf(err)
    const notBefore =
      (err instanceof AcmeProblemError && err.retryAfterMs !== undefined ? at + err.retryAfterMs : undefined) ??
      retryAfterText(error)
    for (const name of names) {
      const kept = (this.#records.get(name)?.at ?? []).filter((t) => at - t < DAY_MS)
      this.#records.set(name, {
        at: [...kept, at],
        error,
        ...(problem ? { problem } : {}),
        ...(notBefore === undefined ? {} : { notBefore }),
      })
    }
    return this.#save()
  }

  /** The names got their certificate. */
  clear(names: readonly string[]): Promise<void> {
    let changed = false
    for (const name of names) changed = this.#records.delete(name) || changed
    return changed ? this.#save() : Promise.resolve()
  }

  /** Resolves once every write so far has landed. */
  settled(): Promise<void> {
    return this.#writing.catch(() => {})
  }

  #save(): Promise<void> {
    const text = `${JSON.stringify(Object.fromEntries(this.#records), null, 2)}\n`
    this.#writing = this.#writing.catch(() => {}).then(() => writeAtomic(this.#file, text))
    return this.#writing
  }
}
