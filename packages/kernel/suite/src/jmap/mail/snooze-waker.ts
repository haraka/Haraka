import type { Logger } from 'haraka/core'
import type { JmapAccount } from '../account.ts'
import type { JmapPrincipal } from '../protocol.ts'
import { snoozes, wake } from './snooze.ts'

export interface SnoozeWakerOptions {
  readonly now: () => number
  /** The user's own account, open for waking: the server's cached one. */
  readonly open: (principal: JmapPrincipal) => Promise<JmapAccount>
  /** The earliest wake time of the user's own account, read without opening its mail view; null when none. */
  readonly peek: (principal: JmapPrincipal) => Promise<number | null>
  readonly log: Logger
}

/** A failed wake is tried again after this long. */
const RETRY_MS = 60_000
/** `setTimeout` keeps no longer than this; the timer re-arms after it. */
const MAX_TIMER_MS = 3_600_000

interface Entry {
  readonly principal: JmapPrincipal
  /** When the next wake is due. */
  at: number
}

/**
 * Wakes snoozed mail: one timer to the earliest wake time of the users this process knows. A process learns of a
 * user from the snoozes it handles itself and from `scan`. Waking is one store commit per message, so processes
 * that wake the same message at once cannot double it; a wake that another process did finds nothing.
 */
export class SnoozeWaker {
  readonly #o: SnoozeWakerOptions
  readonly #entries = new Map<string, Entry>()
  #timer: NodeJS.Timeout | undefined
  #running: Promise<void> = Promise.resolve()
  #closed = false

  constructor(o: SnoozeWakerOptions) {
    this.#o = o
  }

  /** A snooze until `until` was written for the user. */
  track(principal: JmapPrincipal, until: number): void {
    const known = this.#entries.get(principal.username)
    if (!known || until < known.at) this.#entries.set(principal.username, { principal, at: until })
    this.#arm()
  }

  /** Reads the users' records: what is already due wakes at once (the catch-up after a restart). */
  async scan(principals: Iterable<JmapPrincipal>): Promise<void> {
    for (const principal of principals) {
      const until = await this.#o.peek(principal)
      if (until === null) continue
      const known = this.#entries.get(principal.username)
      if (!known || until < known.at) this.#entries.set(principal.username, { principal, at: until })
    }
    await this.wakeDue()
  }

  /** Wakes what is due now; serialised with the timer's runs. */
  wakeDue(): Promise<void> {
    const run = async () => {
      const now = this.#o.now()
      for (const [name, entry] of [...this.#entries]) {
        if (entry.at > now || this.#closed) continue
        try {
          const next = await this.#wakeUser(entry.principal, now)
          if (next === null) this.#entries.delete(name)
          else entry.at = next
        } catch (err) {
          this.#o.log.warn(`reading snoozed mail of ${entry.principal.accountId} failed`, err as Error)
          entry.at = now + RETRY_MS
        }
      }
    }
    this.#running = this.#running.then(run, run).finally(() => this.#arm())
    return this.#running
  }

  async #wakeUser(principal: JmapPrincipal, now: number): Promise<number | null> {
    const account = await this.#o.open(principal)
    let next: number | null = null
    const soonest = (at: number) => {
      next = next === null ? at : Math.min(next, at)
    }
    for (const record of (await snoozes(account)).values()) {
      if (record.until > now) soonest(record.until)
      else
        try {
          await wake(account, record, now)
        } catch (err) {
          this.#o.log.warn(`waking ${record.emailId} of ${account.id} failed`, err as Error)
          soonest(now + RETRY_MS)
        }
    }
    return next
  }

  #arm(): void {
    clearTimeout(this.#timer)
    if (this.#closed || !this.#entries.size) return
    const soonest = Math.min(...[...this.#entries.values()].map((e) => e.at))
    this.#timer = setTimeout(
      () => void this.wakeDue().catch((err) => this.#o.log.warn('waking snoozed mail failed', err as Error)),
      Math.min(Math.max(soonest - this.#o.now(), 0), MAX_TIMER_MS),
    )
    this.#timer.unref()
  }

  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#timer)
    await this.#running
  }
}
