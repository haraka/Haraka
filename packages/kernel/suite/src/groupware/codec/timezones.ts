import type { TimeZoneSource } from '../codec.ts'
import type { LocalDateTime, TimeZoneId } from '../jscalendar.ts'
import { ownValue } from './patch.ts'

/** Only zones Intl knows: TZIDs come from mail and clients, so caching misses would keep any string forever. */
const formats = new Map<string, Intl.DateTimeFormat>()

/** IANA names and aliases are at most three segments of about 30 characters. */
const MAX_ZONE_LENGTH = 64

function format(zone: string): Intl.DateTimeFormat | null {
  const cached = formats.get(zone)
  if (cached !== undefined) return cached
  // V8 also accepts offset strings such as "+01:00"; those are not zone names.
  if (zone.length > MAX_ZONE_LENGTH || !/^[A-Za-z]/.test(zone)) return null
  try {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    formats.set(zone, f)
    return f
  } catch {
    return null
  }
}

/** An IANA name (or alias) Node's ICU knows. */
export const isIanaZone = (zone: string): boolean => format(zone) !== null

/** `YYYY-MM-DDThh:mm:ss` read as if UTC, in ms. */
export function localMs(local: LocalDateTime): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(local)
  if (!m) return Number.NaN
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** The inverse of `localMs`. */
export function toLocal(ms: number): LocalDateTime {
  const d = new Date(ms)
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

function offset(zone: TimeZoneId, utc: number): number | null {
  const f = format(zone)
  if (!f) return null
  const t = Math.floor(utc / 1000) * 1000
  const parts: Record<string, number> = {}
  for (const p of f.formatToParts(t)) if (p.type !== 'literal') parts[p.type] = Number(p.value)
  const local = Date.UTC(
    parts.year as number,
    (parts.month as number) - 1,
    parts.day as number,
    parts.hour as number,
    parts.minute as number,
    parts.second as number,
  )
  return local - t
}

const HOURS_14 = 14 * 3600_000

/** IANA zones from Node's ICU data (`Intl`); RFC 5545 §3.3.5 gap and overlap rules. */
export const intlTimeZones: TimeZoneSource = {
  offset,
  toUtc(zone, local) {
    const wall = localMs(local)
    if (Number.isNaN(wall)) return null
    const before = offset(zone, wall - HOURS_14)
    const after = offset(zone, wall + HOURS_14)
    if (before === null || after === null) return null
    const fits = [before, after].map((o) => wall - o).filter((t) => offset(zone, t) === wall - t)
    // An overlap matches both offsets: the first occurrence is the earlier instant. A gap matches neither: the
    // offset from before the gap moves the time past it.
    return fits.length > 0 ? Math.min(...fits) : wall - before
  },
}

/** Windows zone names Exchange and Outlook write, mapped as CLDR windowsZones maps their "001" territory. */
const WINDOWS_ZONES: Readonly<Record<string, string>> = {
  'Dateline Standard Time': 'Etc/GMT+12',
  'Hawaiian Standard Time': 'Pacific/Honolulu',
  'Alaskan Standard Time': 'America/Anchorage',
  'Pacific Standard Time': 'America/Los_Angeles',
  'US Mountain Standard Time': 'America/Phoenix',
  'Mountain Standard Time': 'America/Denver',
  'Central Standard Time': 'America/Chicago',
  'Eastern Standard Time': 'America/New_York',
  'Atlantic Standard Time': 'America/Halifax',
  'E. South America Standard Time': 'America/Sao_Paulo',
  UTC: 'Etc/UTC',
  'GMT Standard Time': 'Europe/London',
  'Greenwich Standard Time': 'Atlantic/Reykjavik',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Romance Standard Time': 'Europe/Paris',
  'Central European Standard Time': 'Europe/Warsaw',
  'GTB Standard Time': 'Europe/Bucharest',
  'FLE Standard Time': 'Europe/Kiev',
  'South Africa Standard Time': 'Africa/Johannesburg',
  'Israel Standard Time': 'Asia/Jerusalem',
  'Russian Standard Time': 'Europe/Moscow',
  'Arabian Standard Time': 'Asia/Dubai',
  'India Standard Time': 'Asia/Kolkata',
  'SE Asia Standard Time': 'Asia/Bangkok',
  'China Standard Time': 'Asia/Shanghai',
  'Singapore Standard Time': 'Asia/Singapore',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'Korea Standard Time': 'Asia/Seoul',
  'AUS Eastern Standard Time': 'Australia/Sydney',
  'New Zealand Standard Time': 'Pacific/Auckland',
}

/**
 * The IANA zone a TZID names (draft-ietf-calext-jscalendar-icalendar §2.1.5): the name itself, the IANA tail of a
 * path-style TZID (`/mozilla.org/20050126_1/America/New_York`), or a Windows zone name. Null when none fits.
 */
export function ianaZoneFor(tzid: string): string | null {
  if (isIanaZone(tzid)) return tzid
  const parts = tzid.split('/').filter((p) => p !== '')
  // IANA names have at most three segments: only the last two or three can be one.
  for (let i = Math.max(1, parts.length - 3); i < parts.length - 1; i++) {
    const tail = parts.slice(i).join('/')
    if (isIanaZone(tail)) return tail
  }
  return ownValue(WINDOWS_ZONES, tzid) ?? null
}
