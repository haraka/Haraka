import { intlTimeZones, isIanaZone } from 'haraka-suite/groupware'

/** RFC 8984 §1.4.4 LocalDateTime (no zone, no fractions kept). */
export const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/
/** RFC 8620 §1.4 UTCDate. */
export const UTC_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

/** A LocalDateTime read as if UTC, in ms; NaN when malformed. */
export function localMs(local: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(local)
  if (!m) return Number.NaN
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
}

/** The inverse of `localMs`. */
export const toLocal = (ms: number): string => new Date(ms).toISOString().slice(0, 19)

/** RFC 8620 UTCDate at whole seconds. */
export const toUtcDate = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`

export const isZone = (zone: unknown): zone is string => typeof zone === 'string' && isIanaZone(zone)

/** The UTC instant of a wall-clock time in `zone` (RFC 5545 §3.3.5 gap and overlap rules). */
export function zonedToUtc(local: string, zone: string): number {
  return intlTimeZones.toUtc(zone, local) ?? localMs(local)
}

/** The wall-clock time in `zone` of a UTC instant. */
export function utcToZoned(utc: number, zone: string): string {
  return toLocal(utc + (intlTimeZones.offset(zone, utc) ?? 0))
}

export interface Duration {
  readonly negative: boolean
  /** Nominal days (weeks folded in). */
  readonly days: number
  /** Exact seconds. */
  readonly seconds: number
}

/** RFC 8984 §1.4.6 Duration / SignedDuration; null when malformed. */
export function parseDuration(d: unknown): Duration | null {
  if (typeof d !== 'string') return null
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(d)
  if (!m || d.endsWith('P') || d.endsWith('T')) return null
  const n = (i: number) => Number(m[i] ?? 0)
  return { negative: m[1] === '-', days: n(2) * 7 + n(3), seconds: n(4) * 3600 + n(5) * 60 + n(6) }
}

/** Approximate length, days as 24 h: for limits only. */
export const durationMs = (d: Duration) => (d.negative ? -1 : 1) * (d.days * 86_400 + d.seconds) * 1000

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const days = Math.floor(total / 86_400)
  const rest = total % 86_400
  const h = Math.floor(rest / 3600)
  const m = Math.floor((rest % 3600) / 60)
  const s = rest % 60
  const time = `${h ? `${h}H` : ''}${m ? `${m}M` : ''}${s ? `${s}S` : ''}`
  const body = `${days ? `${days}D` : ''}${time ? `T${time}` : ''}`
  return `P${body || 'T0S'}`
}

/**
 * The UTC span of one occurrence starting at the local `start` in `zone` (RFC 8984 §1.4.6: the days of a duration are
 * nominal, added in local time; the rest is exact).
 */
export function span(start: string, zone: string, duration: unknown): { start: number; end: number } {
  const from = zonedToUtc(start, zone)
  const d = parseDuration(duration ?? 'PT0S') ?? { negative: false, days: 0, seconds: 0 }
  const dayEnd = d.days ? zonedToUtc(toLocal(localMs(start) + d.days * 86_400_000), zone) : from
  return { start: from, end: dayEnd + d.seconds * 1000 }
}
