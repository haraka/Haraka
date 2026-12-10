/** Proleptic Gregorian dates as day numbers (days since 1970-01-01) and wall-clock times as "local ms". */

export const DAY_MS = 86_400_000

/** Days since 1970-01-01 of a civil date; `month` is 1–12 and may overflow (H. Hinnant's days_from_civil). */
export function dayNumber(year: number, month: number, day: number): number {
  const y = year + Math.floor((month - 1) / 12)
  const m = ((((month - 1) % 12) + 12) % 12) + 1
  const yy = m <= 2 ? y - 1 : y
  const era = Math.floor(yy / 400)
  const yoe = yy - era * 400
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + day - 1
  return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468
}

export interface Civil {
  readonly year: number
  readonly month: number
  readonly day: number
}

/** The inverse of `dayNumber`. */
export function civil(dayNo: number): Civil {
  const z = dayNo + 719468
  const era = Math.floor(z / 146097)
  const doe = z - era * 146097
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365)
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const month = mp < 10 ? mp + 3 : mp - 9
  return { year: yoe + era * 400 + (month <= 2 ? 1 : 0), month, day: doy - Math.floor((153 * mp + 2) / 5) + 1 }
}

/** 0 = Monday … 6 = Sunday. */
export const weekday = (dayNo: number): number => (((dayNo + 3) % 7) + 7) % 7

export const isLeapYear = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0

export const monthLength = (y: number, m: number): number => dayNumber(y, m + 1, 1) - dayNumber(y, m, 1)

export const yearLength = (y: number): number => (isLeapYear(y) ? 366 : 365)

/** The first day of week 1 of `year`: the week (starting on `wkst`) holding January 4th (RFC 5545 §3.3.10 BYWEEKNO). */
export function week1Start(year: number, wkst: number): number {
  const jan4 = dayNumber(year, 1, 4)
  return jan4 - ((weekday(jan4) - wkst + 7) % 7)
}

/** The ISO-style week of a day under `wkst`: its week-numbering year, number and that year's week count. */
export function weekOf(dayNo: number, wkst: number): { readonly no: number; readonly weeks: number } {
  const start = dayNo - ((weekday(dayNo) - wkst + 7) % 7)
  const year = civil(start + 3).year
  const first = week1Start(year, wkst)
  return { no: (start - first) / 7 + 1, weeks: (week1Start(year + 1, wkst) - first) / 7 }
}

/** `YYYY-MM-DDThh:mm:ss` as local ms; NaN when malformed. Fractional seconds are dropped. */
export function parseLocal(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2}))?/.exec(s)
  if (!m) return Number.NaN
  const n = (i: number) => Number(m[i] ?? 0)
  return dayNumber(n(1), n(2), n(3)) * DAY_MS + (n(4) * 3600 + n(5) * 60 + n(6)) * 1000
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** The inverse of `parseLocal`. */
export function formatLocal(ms: number): string {
  const dayNo = Math.floor(ms / DAY_MS)
  const { year, month, day } = civil(dayNo)
  const s = Math.floor((ms - dayNo * DAY_MS) / 1000)
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`
}
