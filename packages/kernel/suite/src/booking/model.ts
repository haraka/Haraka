import { isIanaZone } from '#groupware'
import { type Locale, matchLocale } from 'haraka/i18n'

/** JSCalendar weekday codes (RFC 8984 §4.3.3 `byDay`), Monday first. */
export const WEEKDAYS = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'] as const
export type Weekday = (typeof WEEKDAYS)[number]

/** A part of a day, `HH:MM` wall-clock times in the page's zone; `end` may be `24:00`. */
export interface HoursRange {
  readonly start: string
  readonly end: string
}

export type WeeklyHours = { readonly [day in Weekday]?: readonly HoursRange[] }

/** What availability is computed from. Minutes, except `maxDaysAhead`. */
export interface BookingRules {
  readonly duration: number
  /** Minutes between slot starts. */
  readonly slotStep: number
  readonly hours: WeeklyHours
  /** The IANA zone `hours` are read in. */
  readonly timeZone: string
  /** The earliest slot starts this long after now. */
  readonly minNotice: number
  /** The latest slot starts at most this many days after now. */
  readonly maxDaysAhead: number
  /** Free time a booking needs before it, and that it keeps free after it. */
  readonly bufferBefore: number
  readonly bufferAfter: number
  /** Bookings of the page per day in its zone; null: no cap. */
  readonly maxPerDay: number | null
}

/** One booking page, kept with the owner's account (JMAP `BookingPage`). */
export interface BookingPage extends BookingRules {
  readonly id: string
  /** The page's address, `/book/<slug>`: unique on the server. */
  readonly slug: string
  readonly title: string
  /** The name visitors see the page under; empty: the account's display name, else none. Never the address. */
  readonly shownAs: string
  readonly description: string
  /** Text or a URL; empty: none. */
  readonly location: string
  /** Calendar ids whose events make the owner busy; null: every calendar that counts for availability. */
  readonly busyCalendarIds: Readonly<Record<string, true>> | null
  /** Where bookings go; null: the default calendar. */
  readonly calendarId: string | null
  /** Mail the owner a notice for each booking, change and cancellation (the event appears either way). */
  readonly notifyOwner: boolean
  readonly enabled: boolean
  /** Bookings get a video call through the loaded provider (a plugin); without one they go on without video. */
  readonly video: boolean
  /** The language of the page and of what its visitors receive; empty: the visitor's own (`languageOf.forRequest`). */
  readonly language: '' | Locale
}

export type BookingPageInput = Omit<BookingPage, 'id'>

/** Google Calendar's appointment schedule defaults: a 4-hour minimum lead time; weekdays 9 to 5. */
export const PAGE_DEFAULTS: BookingPageInput = {
  slug: '',
  title: '',
  shownAs: '',
  description: '',
  duration: 30,
  slotStep: 30,
  hours: Object.fromEntries(['mo', 'tu', 'we', 'th', 'fr'].map((d) => [d, [{ start: '09:00', end: '17:00' }]])),
  timeZone: 'Etc/UTC',
  minNotice: 240,
  maxDaysAhead: 60,
  bufferBefore: 0,
  bufferAfter: 0,
  maxPerDay: null,
  location: '',
  busyCalendarIds: null,
  calendarId: null,
  notifyOwner: false,
  enabled: true,
  video: false,
  language: '',
}

export const LIMITS = {
  pagesPerAccount: 50,
  title: 200,
  description: 4000,
  location: 500,
  slugMin: 3,
  slugMax: 64,
  rangesPerDay: 6,
  duration: [5, 720],
  slotStep: [5, 720],
  minNotice: [0, 60 * 24 * 90],
  maxDaysAhead: [1, 365],
  buffer: [0, 720],
  maxPerDay: [1, 200],
  calendars: 100,
} as const

const isSlugChar = (c: string) => (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-'

/** Lower-case letters, digits and inner hyphens: the same in every URL and never percent-encoded. */
export function isSlug(s: unknown): s is string {
  if (typeof s !== 'string' || s.length < LIMITS.slugMin || s.length > LIMITS.slugMax) return false
  if (s.startsWith('-') || s.endsWith('-')) return false
  for (const c of s) if (!isSlugChar(c)) return false
  return true
}

/** `HH:MM` as minutes after midnight, `24:00` included; NaN when malformed. */
export function minuteOfDay(t: unknown): number {
  if (typeof t !== 'string' || t.length !== 5 || t[2] !== ':') return Number.NaN
  const h = Number(t.slice(0, 2))
  const m = Number(t.slice(3))
  if (!Number.isInteger(h) || !Number.isInteger(m) || m > 59 || h > 24 || (h === 24 && m > 0)) return Number.NaN
  return h * 60 + m
}

const intIn = (v: unknown, [min, max]: readonly [number, number]) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max

const textUpTo = (v: unknown, max: number) => typeof v === 'string' && v.length <= max

/** Ranges that are well-formed, at most `LIMITS.rangesPerDay` a day, and each start before its end. */
function validHours(v: unknown): v is WeeklyHours {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  for (const [day, ranges] of Object.entries(v)) {
    if (!(WEEKDAYS as readonly string[]).includes(day)) return false
    if (!Array.isArray(ranges) || ranges.length > LIMITS.rangesPerDay) return false
    for (const r of ranges) {
      if (typeof r !== 'object' || r === null || Object.keys(r).some((k) => k !== 'start' && k !== 'end')) return false
      const { start, end } = r as Record<string, unknown>
      if (!(minuteOfDay(start) < minuteOfDay(end))) return false
    }
  }
  return true
}

function validCalendars(v: unknown): boolean {
  if (v === null) return true
  if (typeof v !== 'object' || Array.isArray(v)) return false
  const entries = Object.entries(v as object)
  return (
    entries.length > 0 &&
    entries.length <= LIMITS.calendars &&
    entries.every(([k, on]) => on === true && k.length > 0 && k.length <= 255)
  )
}

const CHECKS: { readonly [K in keyof BookingPageInput]: (v: unknown) => boolean } = {
  slug: isSlug,
  title: (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= LIMITS.title,
  shownAs: (v) => textUpTo(v, LIMITS.title),
  description: (v) => textUpTo(v, LIMITS.description),
  location: (v) => textUpTo(v, LIMITS.location),
  duration: (v) => intIn(v, LIMITS.duration),
  slotStep: (v) => intIn(v, LIMITS.slotStep),
  hours: validHours,
  timeZone: (v) => typeof v === 'string' && isIanaZone(v),
  minNotice: (v) => intIn(v, LIMITS.minNotice),
  maxDaysAhead: (v) => intIn(v, LIMITS.maxDaysAhead),
  bufferBefore: (v) => intIn(v, LIMITS.buffer),
  bufferAfter: (v) => intIn(v, LIMITS.buffer),
  maxPerDay: (v) => v === null || intIn(v, LIMITS.maxPerDay),
  busyCalendarIds: validCalendars,
  calendarId: (v) => v === null || (typeof v === 'string' && v.length > 0 && v.length <= 255),
  notifyOwner: (v) => typeof v === 'boolean',
  enabled: (v) => typeof v === 'boolean',
  video: (v) => typeof v === 'boolean',
  language: (v) => v === '' || (typeof v === 'string' && matchLocale(v) === v),
}

/** The properties of `page` that are unknown or invalid; empty when it is a whole valid page. */
export function invalidPageProperties(page: Readonly<Record<string, unknown>>): string[] {
  const bad = Object.keys(page).filter((k) => !(k in CHECKS) && k !== 'id')
  for (const [k, ok] of Object.entries(CHECKS)) if (!ok(page[k])) bad.push(k)
  return bad
}
