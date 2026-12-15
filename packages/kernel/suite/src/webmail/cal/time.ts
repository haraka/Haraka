import { Lru } from 'haraka/core/lru'

/**
 * Wall-clock and duration arithmetic for the calendar views. Occurrence times come from the server (`utcStart`,
 * `utcEnd`, `expandRecurrences`); this module only turns instants into wall-clock times of a zone and back, through
 * `Intl`, and steps through days. A "local ms" is a LocalDateTime (RFC 8984 §1.4.4) read as if it were UTC.
 */

export const DAY_MS = 86_400_000
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/

/** A LocalDateTime or a bare date as local ms; NaN when malformed. */
export function localMs(local: string): number {
  const m = LOCAL.exec(local)
  if (!m) return Number.NaN
  const n = (i: number) => Number(m[i] ?? 0)
  return Date.UTC(n(1), n(2) - 1, n(3), n(4), n(5), n(6))
}

/** The LocalDateTime of local ms. */
export const toLocal = (ms: number): string => new Date(ms).toISOString().slice(0, 19)

/** `YYYY-MM-DD` of local ms. */
export const toDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/** RFC 8620 UTCDate at whole seconds. */
export const toUtcDate = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`

export const startOfDay = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS

/** 0 = Sunday … 6 = Saturday. */
export const weekday = (ms: number): number => new Date(ms).getUTCDay()

/** Zones whose formatter is kept: an invitation may name any TZID, so the zones viewed are not a fixed set. */
export const ZONE_FORMATS = 64

const PARTS = {
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
} as const

const utcParts = new Intl.DateTimeFormat('en-US', { ...PARTS, timeZone: 'Etc/UTC' })
const formatters = new Lru<string, Intl.DateTimeFormat>(ZONE_FORMATS)

function partsFormatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone)
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', { ...PARTS, timeZone: zone })
    } catch {
      // an invitation's TZID need not be an IANA name (Outlook's "Customized Time Zone"); the server reads those as UTC
      return utcParts
    }
    formatters.set(zone, f)
  }
  return f
}

/** The wall-clock time in `zone` of a UTC instant, as local ms. */
export function wallOf(utc: number, zone: string): number {
  const p: Record<string, number> = {}
  for (const part of partsFormatter(zone).formatToParts(utc)) p[part.type] = Number(part.value)
  return Date.UTC(p.year as number, (p.month as number) - 1, p.day, p.hour, p.minute, p.second) + (utc % 1000)
}

/**
 * The UTC instant of a wall-clock time in `zone`. In a DST gap the time is read with the offset before the gap (so
 * 02:30 on a spring-forward night is 03:30); in an overlap the earlier instant wins (RFC 5545 §3.3.5).
 */
export function utcOf(local: number, zone: string): number {
  const before = local - (wallOf(local - DAY_MS, zone) - (local - DAY_MS))
  const after = local - (wallOf(local + DAY_MS, zone) - (local + DAY_MS))
  for (const guess of [Math.min(before, after), Math.max(before, after)])
    if (wallOf(guess, zone) === local) return guess
  return before
}

/** The browser's zone, or UTC. */
export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC'
}

/** Every IANA zone the browser knows, the given ones first if missing. */
export function zoneList(...ensure: readonly string[]): string[] {
  const all = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []
  return [...new Set([...ensure.filter((z) => z !== ''), ...all])]
}

export interface Duration {
  readonly negative: boolean
  /** Nominal days, weeks folded in. */
  readonly days: number
  readonly seconds: number
}

/** RFC 8984 §1.4.6 Duration / SignedDuration; zero when malformed. */
export function parseDuration(d: string | undefined | null): Duration {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d ?? '')
  if (!m) return { negative: false, days: 0, seconds: 0 }
  const n = (i: number) => Number(m[i] ?? 0)
  return { negative: m[1] === '-', days: n(2) * 7 + n(3), seconds: n(4) * 3600 + n(5) * 60 + n(6) }
}

/** Days as 24 h: for wall-clock spans of floating and all-day events. */
export const durationMs = (d: Duration): number => (d.negative ? -1 : 1) * (d.days * 86_400 + d.seconds) * 1000

/** ms → `P1DT2H30M`; `days` false writes whole days as hours (an exact duration). */
export function formatDuration(ms: number, days = true): string {
  const sign = ms < 0 ? '-' : ''
  const total = Math.round(Math.abs(ms) / 1000)
  const d = days ? Math.floor(total / 86_400) : 0
  const rest = total - d * 86_400
  const h = Math.floor(rest / 3600)
  const min = Math.floor((rest % 3600) / 60)
  const s = rest % 60
  const time = `${h ? `${h}H` : ''}${min ? `${min}M` : ''}${s ? `${s}S` : ''}`
  return `${sign}P${d ? `${d}D` : ''}${time ? `T${time}` : d ? '' : 'T0S'}`
}

/** The first day of the week containing `day` (local ms at midnight); `first` 0 = Sunday, 1 = Monday. */
export const startOfWeek = (day: number, first: number): number =>
  startOfDay(day) - ((weekday(day) - first + 7) % 7) * DAY_MS

export function startOfMonth(day: number): number {
  const d = new Date(day)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
}

export function addMonths(day: number, n: number): number {
  const d = new Date(day)
  const target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n + 1, 0)).getUTCDate()
  return target + (Math.min(d.getUTCDate(), last) - 1) * DAY_MS
}
