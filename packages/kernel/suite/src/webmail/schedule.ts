import { compose } from './compose.i18n.ts'
import { dateFormatter } from './format.ts'

/** Send-later presets (RFC 4865 FUTURERELEASE through JMAP `HOLDUNTIL`). Times are local; `now` is injectable. */

/** Local `hour`:00 on the day `days` after `now`'s day, as epoch milliseconds. */
function localAt(now: Date, days: number, hour: number): number {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, 0, 0, 0)
  return d.getTime()
}

/** 08:00 tomorrow. */
export const tomorrowMorning = (now: Date): number => localAt(now, 1, 8)

/** 18:00 today. */
export const thisEvening = (now: Date): number => localAt(now, 0, 18)

/** 08:00 next Saturday (a week ahead when today is Saturday). */
export function saturdayMorning(now: Date): number {
  const ahead = (6 - now.getDay() + 7) % 7 || 7
  return localAt(now, ahead, 8)
}

/** 08:00 next Monday (a week ahead when today is Monday). */
export function mondayMorning(now: Date): number {
  const ahead = (8 - now.getDay()) % 7 || 7
  return localAt(now, ahead, 8)
}

/** The `HOLDUNTIL` value: RFC 3339 in UTC, whole seconds. */
export const holdUntil = (at: number): string => `${new Date(at).toISOString().slice(0, 19)}Z`

/** Why `at` cannot be scheduled, or null. `maxSeconds` is the server's `maxDelayedSend`. */
export function scheduleProblem(at: number, now: number, maxSeconds: number): string | null {
  if (maxSeconds <= 0) return compose.t('schedule.unsupported')
  if (Number.isNaN(at) || at <= now + 60_000) return compose.t('schedule.too-soon')
  if (at - now > maxSeconds * 1000) return compose.t('schedule.too-far', { count: Math.floor(maxSeconds / 86_400) })
  return null
}

/** A time of the day in the language on screen: `Dec 25, 2026, 8:00 AM`, `25 déc. 2026, 8 h 00`. */
export const sendTime = (at: number): string =>
  dateFormatter({ year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at)
