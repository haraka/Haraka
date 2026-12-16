import type { TimeZoneSource } from '../codec.ts'
import type { LocalDateTime, TimeZoneId } from '../jscalendar.ts'
import { DAY_MS, dayNumber, parseLocal } from '../expand/calendar.ts'
import { ownValue } from './patch.ts'

/**
 * Only zones Intl knows, by lower-cased name: TZIDs come from mail and clients, so caching misses, or each letter case
 * Intl accepts of one zone, would keep any number of entries forever.
 */
const formats = new Map<string, Intl.DateTimeFormat>()

/** IANA names and aliases are at most three segments of about 30 characters. */
const MAX_ZONE_LENGTH = 64

function format(zone: string): Intl.DateTimeFormat | null {
  // V8 also accepts offset strings such as "+01:00"; those are not zone names. Zone names are ASCII: the lower-cased
  // key would match U+212A KELVIN SIGN to `k`, a name Intl refuses.
  if (zone.length > MAX_ZONE_LENGTH || !/^[A-Za-z][!-~]*$/.test(zone)) return null
  const key = zone.toLowerCase()
  const cached = formats.get(key)
  if (cached !== undefined) return cached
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
    formats.set(key, f)
    return f
  } catch {
    return null
  }
}

/** An IANA name (or alias) Node's ICU knows. */
export const isIanaZone = (zone: string): boolean => format(zone) !== null

const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/

/** `YYYY-MM-DDThh:mm:ss` read as if UTC, in ms; the arithmetic of `parseLocal`, as `Date.UTC` maps years 0–99 to 1900–1999. */
export const localMs = (local: LocalDateTime): number => (LOCAL.test(local) ? parseLocal(local) : Number.NaN)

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
  const day = dayNumber(parts.year as number, parts.month as number, parts.day as number)
  const local =
    day * DAY_MS + ((parts.hour as number) * 3600 + (parts.minute as number) * 60 + (parts.second as number)) * 1000
  return local - t
}

/**
 * The UTC instant of a wall time from an offset function (RFC 5545 §3.3.5): the offsets `reach` either side of the wall
 * time are the only candidates. An overlap fits both and takes the earlier instant; a gap fits neither and uses the
 * offset before it, which moves the time past the gap. `reach` must exceed the zone's largest offset.
 */
export function wallToUtc(offset: (utc: number) => number, wall: number, reach: number): number {
  const before = offset(wall - reach)
  const after = offset(wall + reach)
  const fits = [before, after].map((o) => wall - o).filter((t) => offset(t) === wall - t)
  return fits.length > 0 ? Math.min(...fits) : wall - before
}

/** IANA offsets lie within ±14 hours (Pacific/Kiritimati, Etc/GMT+12). */
const IANA_REACH = 14 * 3600_000

/** IANA zones from Node's ICU data (`Intl`); RFC 5545 §3.3.5 gap and overlap rules. */
export const intlTimeZones: TimeZoneSource = {
  offset,
  toUtc(zone, local) {
    const wall = localMs(local)
    if (Number.isNaN(wall) || format(zone) === null) return null
    return wallToUtc((t) => offset(zone, t) as number, wall, IANA_REACH)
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
