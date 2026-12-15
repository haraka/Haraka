const DAY = 86_400_000

/** `YYYY-MM-DD` (UTC) `days` after `now`: a seeded date that never falls behind the run. */
export function daysAhead(days: number, now = Date.now()): string {
  return new Date(now + days * DAY).toISOString().slice(0, 10)
}

/**
 * The day of the seeded invitation: the next 17 December at least three days ahead. December keeps New York and
 * London on standard time, so its 09:00 in New York stays 14:00 in London.
 */
export function planningDay(now = Date.now()): string {
  const soon = new Date(now + 3 * DAY)
  const late = soon.getUTCMonth() === 11 && soon.getUTCDate() > 17
  return `${soon.getUTCFullYear() + (late ? 1 : 0)}-12-17`
}
