import { intlTimeZones } from '#groupware'
import { type BookingRules, minuteOfDay, WEEKDAYS } from './model.ts'

const MINUTE = 60_000
const DAY = 86_400_000

/** A span of busy time; `booking` marks one of the page's own bookings, which keeps its buffers and counts per day. */
export interface Busy {
  readonly start: number
  readonly end: number
  readonly booking?: boolean
}

export interface Slot {
  readonly start: number
  readonly end: number
}

/** Wall-clock ms in `zone` (local time read as if UTC). */
const wall = (zone: string, t: number) => t + (intlTimeZones.offset(zone, t) as number)

/** The UTC instant of a wall-clock time; a time in a DST gap comes back past the gap (RFC 5545 §3.3.5). */
const instant = (zone: string, local: number) =>
  intlTimeZones.toUtc(zone, new Date(local).toISOString().slice(0, 19)) as number

const overlaps = (s1: number, e1: number, s2: number, e2: number) => s1 < e2 && s2 < e1

function blocked(r: BookingRules, busy: readonly Busy[], start: number, end: number): boolean {
  const before = r.bufferBefore * MINUTE
  const after = r.bufferAfter * MINUTE
  for (const b of busy) {
    if (overlaps(b.start, Math.max(b.end, b.start + 1), start - before, end + after)) return true
    if (b.booking && overlaps(b.start - before, b.end + after, start, end)) return true
  }
  return false
}

/**
 * The slots a page offers at `now`: its weekly hours read in its zone day by day (so DST moves them with the wall clock;
 * a slot whose start falls in a DST gap is skipped), minus busy time and the buffers, from `now + minNotice` to
 * `now + maxDaysAhead`, and no slots on a day holding `maxPerDay` bookings. `range` narrows the starts.
 */
export function freeSlots(
  r: BookingRules,
  now: number,
  busy: readonly Busy[],
  range: { readonly start: number; readonly end: number } = { start: -Infinity, end: Infinity },
): Slot[] {
  const first = Math.max(now + r.minNotice * MINUTE, range.start)
  const last = Math.min(now + r.maxDaysAhead * DAY, range.end - 1)
  if (first > last) return []
  const zone = r.timeZone
  const booked = new Map<number, number>()
  for (const b of busy)
    if (b.booking) {
      const day = Math.floor(wall(zone, b.start) / DAY)
      booked.set(day, (booked.get(day) ?? 0) + 1)
    }
  const out = new Map<number, Slot>()
  for (let day = Math.floor(wall(zone, first) / DAY); day <= Math.floor(wall(zone, last) / DAY); day++) {
    if (r.maxPerDay !== null && (booked.get(day) ?? 0) >= r.maxPerDay) continue
    // day 0 (1 January 1970) was a Thursday
    const weekday = WEEKDAYS[(((day + 3) % 7) + 7) % 7] as (typeof WEEKDAYS)[number]
    for (const hours of r.hours[weekday] ?? []) {
      const from = minuteOfDay(hours.start)
      const to = minuteOfDay(hours.end)
      const rangeEnd = instant(zone, day * DAY + to * MINUTE)
      for (let m = from; m + r.duration <= to; m += r.slotStep) {
        const local = day * DAY + m * MINUTE
        const start = instant(zone, local)
        const end = start + r.duration * MINUTE
        if (wall(zone, start) !== local || end > rangeEnd || start < first || start > last || out.has(start)) continue
        if (!blocked(r, busy, start, end)) out.set(start, { start, end })
      }
    }
  }
  return [...out.values()].sort((a, b) => a.start - b.start)
}

/** Whether `start` is one of the slots `freeSlots` offers. */
export const isOffered = (r: BookingRules, now: number, busy: readonly Busy[], start: number): boolean =>
  freeSlots(r, now, busy, { start, end: start + 1 }).some((s) => s.start === start)
