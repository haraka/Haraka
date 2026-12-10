import { campaignOf, poolOf, type QueueItem } from '@haraka/queue'
import type { EgressSource, PoolMember, PoolSelection, WarmupStep } from './shaping.ts'

const HOUR = 3_600_000
const DAY = 86_400_000

/**
 * The egress pool for an item: the pool it is bound to (`Destination.pool`, set by injection or rebind), else a
 * header naming the pool (authenticated senders only: anyone else could pick an operator's best-reputation IPs), else
 * its campaign, its tenant, its sender's domain, its recipient domain, else the default. A name the rules do not
 * define is passed over.
 */
export function choosePool(
  sel: PoolSelection,
  pools: ReadonlyMap<string, readonly PoolMember[]>,
  item: QueueItem,
  header: string | null,
): string {
  const bound = poolOf(item)
  if (bound !== null && pools.has(bound)) return bound
  const named = header?.trim()
  if (named && item.origin.auth !== null && pools.has(named)) return named
  const campaign = campaignOf(item)
  return (
    (campaign !== null ? sel.campaigns.get(campaign) : undefined) ??
    (item.tenant !== null ? sel.tenants.get(item.tenant) : undefined) ??
    (item.mailFrom.host ? sel.senderDomains.get(item.mailFrom.host.toLowerCase()) : undefined) ??
    sel.domains.get(item.destination.domain.toLowerCase()) ??
    sel.default
  )
}

export interface WarmupStage {
  /** Day 1 is the start date; before it, day 1. */
  readonly day: number
  /** The schedule's last day; after it the source has no warm-up caps. */
  readonly lastDay: number
  readonly perHour: number | null
  readonly perDay: number | null
}

/** Where a source is in its warm-up schedule today, or null once the schedule is over. */
export function warmupStage(source: EgressSource, now: number): WarmupStage | null {
  const w = source.warmup
  if (!w || w.steps.length === 0) return null
  const day = Math.max(1, Math.floor((now - w.start) / DAY) + 1)
  const lastDay = (w.steps.at(-1) as WarmupStep).day
  if (day > lastDay) return null
  let step = w.steps[0] as WarmupStep
  for (const s of w.steps) if (s.day <= day) step = s
  return { day, lastDay, perHour: step.perHour, perDay: step.perDay }
}

/** A source's warm-up caps today, or null once its schedule is over. */
export function warmupCaps(
  source: EgressSource,
  now: number,
): { perHour: number | null; perDay: number | null } | null {
  const s = warmupStage(source, now)
  return s && { perHour: s.perHour, perDay: s.perDay }
}

/** Messages a source sent this UTC hour and day. */
export class SendCounter {
  #hour = -1
  #day = -1
  #hourCount = 0
  #dayCount = 0

  #roll(now: number): void {
    const hour = Math.floor(now / HOUR)
    const day = Math.floor(now / DAY)
    if (hour !== this.#hour) {
      this.#hour = hour
      this.#hourCount = 0
    }
    if (day !== this.#day) {
      this.#day = day
      this.#dayCount = 0
    }
  }

  add(now: number, n = 1): void {
    this.#roll(now)
    this.#hourCount += n
    this.#dayCount += n
  }

  counts(now: number): { hour: number; day: number } {
    this.#roll(now)
    return { hour: this.#hourCount, day: this.#dayCount }
  }
}

/**
 * Smooth weighted round robin (as nginx's upstream): weights 3:1 give a a b a, a a b a, ... with no burst on one
 * source, and a member left out (busy, suspended) simply does not take part in that pick.
 */
export class WeightedRotation {
  readonly #current = new Map<string, number>()

  pick(candidates: readonly PoolMember[]): string | null {
    let total = 0
    let best: PoolMember | null = null
    let bestWeight = Number.NEGATIVE_INFINITY
    for (const c of candidates) {
      const w = (this.#current.get(c.source) ?? 0) + c.weight
      this.#current.set(c.source, w)
      total += c.weight
      if (w > bestWeight) {
        best = c
        bestWeight = w
      }
    }
    if (!best) return null
    this.#current.set(best.source, bestWeight - total)
    return best.source
  }
}
