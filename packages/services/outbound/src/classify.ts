import type { BounceCategory, EnhancedStatus, Reply } from '@haraka/core'

/**
 * How a deferred recipient is retried. Only the reply code makes a failure permanent (5xx bounces, 4xx is retried,
 * RFC 5321 §4.2.1); the bounce category says how to wait: `backoff` (fewer connections to the destination and a
 * longer minimum delay), `greylist` (a minimum the greylist needs), or the plain `schedule`.
 */
export type RetryClass = 'backoff' | 'greylist' | 'schedule'

export function retryClass(category: BounceCategory, reply: Reply): RetryClass {
  if (category === 'rate_limit' || category === 'reputation') return 'backoff'
  if (category === 'greylist') return 'greylist'
  // a 421 closes the connection (RFC 5321 §3.8): the server sheds load, so the destination gets fewer connections
  return reply.code === 421 ? 'backoff' : 'schedule'
}

/** Delay a retry class needs at least, whatever the schedule says (a greylist rarely passes within 5 minutes). */
export const retryMinimumMs: Readonly<Partial<Record<RetryClass, number>>> = {
  greylist: 5 * 60_000,
  backoff: 10 * 60_000,
}

export interface RetryPlan {
  /** Null: the schedule is used up; the recipients bounce. */
  readonly nextAttemptAt: number | null
}

/**
 * The next attempt after attempt `attempt` (1-based) failed for a reason of retry class `retry`. The schedule gives one delay per attempt; past
 * its end, or past `maxAgeMs` since queueing, the message bounces (`OutboundOptions.retrySchedule`). Delays get
 * ±10% jitter so a destination's deferred items do not all retry at once.
 */
export function planRetry(opts: {
  readonly attempt: number
  readonly retry: RetryClass
  readonly scheduleMs: readonly number[]
  readonly queuedAt: number
  readonly maxAgeMs: number
  readonly now: number
  readonly random?: () => number
}): RetryPlan {
  const base = opts.scheduleMs[opts.attempt - 1]
  if (base === undefined) return { nextAttemptAt: null }
  const jitter = 1 + ((opts.random ?? Math.random)() * 0.2 - 0.1)
  const delay = Math.max(Math.round(base * jitter), retryMinimumMs[opts.retry] ?? 0)
  const next = opts.now + delay
  if (next - opts.queuedAt > opts.maxAgeMs) return { nextAttemptAt: null }
  return { nextAttemptAt: next }
}

/** `1m, 5m*2, 1h` → ms per attempt; `*n` repeats a delay. */
export function parseSchedule(items: readonly string[], parseDuration: (text: string) => number): number[] {
  const out: number[] = []
  for (const item of items) {
    const [delay = '', times = '1'] = item.trim().split('*')
    const ms = parseDuration(delay.trim())
    const n = Number(times)
    if (!Number.isInteger(n) || n < 1 || !Number.isFinite(ms) || ms < 0) {
      throw new Error(`bad retry schedule entry '${item}'`)
    }
    for (let i = 0; i < n; i++) out.push(ms)
  }
  return out
}

/** `30s`, `5m`, `2h`, `1d`, `250ms` or bare seconds, in ms. */
export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(text.trim())
  if (!m) return Number.NaN
  const n = Number(m[1])
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? 's'] as number
  return n * unit
}

/** A failure DSN reports a 5.x.x status; a temporary code that ran out of retries keeps its subject and detail. */
export const permanentStatus = (status: EnhancedStatus | undefined, fallback: EnhancedStatus): EnhancedStatus =>
  status ? (`5${status.slice(1)}` as EnhancedStatus) : fallback
