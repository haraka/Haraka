import type { JCal, VCardDocument, VCardVersion } from './content-line.ts'
import type { JSCalendarEvent, LocalDateTime, TimeZoneId } from './jscalendar.ts'
import type { Card } from './jscontact.ts'
import type { CalendarIndex, CardIndex, ParsedCalendar, ParsedCard, ParsedItip, Span } from './parsed.ts'

/** What indexing needs besides the bytes. */
export interface IndexOptions {
  /** Instances and alarms are computed inside this UTC range (default `indexWindow(now)`). */
  readonly window: Span
  /** Resolves a TZID with no VTIMEZONE in the object; RFC 7809 lets clients omit IANA zones. */
  readonly timeZones?: TimeZoneSource
}

/** IANA zones from Intl/Temporal; a VTIMEZONE in the object wins for that object (RFC 7809 §3). */
export interface TimeZoneSource {
  /** UTC offset in ms at a UTC instant; null for an unknown zone. */
  offset(zone: TimeZoneId, utc: number): number | null
  /** The UTC instant of a wall-clock time; for a DST gap the time after the gap, for an overlap the first (RFC 5545 §3.3.5). */
  toUtc(zone: TimeZoneId, local: LocalDateTime): number | null
}

/**
 * iCalendar ⇄ jCal ⇄ JSCalendar. Every method throws `GroupwareError` `GW_INVALID_DATA` with a reason for input it
 * refuses. JSCalendar conversion follows draft-ietf-calext-jscalendar-icalendar, lossless (the `iCalendar` property).
 */
export interface ICalendarCodec {
  parse(bytes: Uint8Array): JCal
  /** CRLF, folding at 75 octets, UTF-8 (RFC 5545 §3.1). */
  serialize(ical: JCal): Uint8Array
  /** Main component plus overrides, or stand-alone instances (§2.1.3); ignores VTODO/VJOURNAL/VFREEBUSY. */
  toJSCalendar(ical: JCal): { readonly method: string | null; readonly events: readonly JSCalendarEvent[] }
  /** Adds the VTIMEZONEs the events name and a PRODID; `method` makes an iTIP message. */
  fromJSCalendar(
    events: readonly JSCalendarEvent[],
    opts?: { readonly method?: string; readonly prodId?: string },
  ): JCal
  index(ical: JCal, opts: IndexOptions): CalendarIndex
}

/** vCard 3.0/4.0 ⇄ jCard ⇄ JSContact per RFC 9555 (as updated by RFC 9982), lossless through `vCardProps`. */
export interface VCardCodec {
  /** vCard 3.0 values are mapped to their 4.0 jCard types; `version` remembers the original. */
  parse(bytes: Uint8Array): VCardDocument
  /** Writes `version`, defaulting to the document's own; 3.0 output for clients that asked for it (RFC 6352 §5.1.1). */
  serialize(doc: VCardDocument, version?: VCardVersion): Uint8Array
  toJSContact(doc: VCardDocument): Card
  fromJSContact(card: Card, version: VCardVersion): VCardDocument
  /** `name` is the object name, the UID fallback for a vCard without UID. */
  index(doc: VCardDocument, name: string): CardIndex
}

/** The one entry point DAV and JMAP use before `GroupwareStore.put`. */
export interface GroupwareParser {
  /**
   * Parses and validates an object resource for a collection of `kind`: one UID, no METHOD, one component type
   * (RFC 4791 §4.1), vCard 3.0 or 4.0 (RFC 6352 §5.1). Throws `GW_INVALID_DATA` or `GW_UNSUPPORTED`.
   */
  parseObject(kind: 'calendar', bytes: Uint8Array, name: string, opts: IndexOptions): ParsedCalendar
  parseObject(kind: 'addressbook', bytes: Uint8Array, name: string, opts: IndexOptions): ParsedCard
  /** An iTIP message (iMIP body, scheduling outbox POST); throws `GW_INVALID_DATA` with reason `method` without METHOD. */
  parseItip(bytes: Uint8Array, opts: IndexOptions): ParsedItip
}

export interface ExpandedInstance {
  /** Null for a non-recurring event. */
  readonly recurrenceId: LocalDateTime | null
  readonly utcStart: number
  readonly utcEnd: number
  /** The instance with its override applied, `recurrenceRule`/`recurrenceOverrides` removed, `start` shifted. */
  readonly event: JSCalendarEvent
}

/**
 * Recurrence and time-zone expansion: RRULE (via `rrule`, BSD-3), RDATE, EXDATE, overrides incl.
 * THISANDFUTURE, floating and all-day times, DST gaps and overlaps. CalDAV time-range and `expand`, free-busy, JMAP
 * `expandRecurrences` and the index all use it.
 */
export interface RecurrenceExpander {
  /**
   * Instances overlapping `range`, ascending by `utcStart`. Floating times are read in `floatingTimeZone`. Throws
   * `GroupwareError` `GW_LIMIT` past `limit` instances (JMAP `cannotCalculateOccurrences` / CalDAV 507).
   */
  expand(
    event: JSCalendarEvent,
    range: Span,
    opts: { readonly floatingTimeZone: TimeZoneId; readonly limit: number; readonly timeZones?: TimeZoneSource },
  ): Iterable<ExpandedInstance>
}

const addYears = (t: number, years: number) => {
  const d = new Date(t)
  return d.setUTCFullYear(d.getUTCFullYear() + years)
}

/** The default index window: two calendar years either side of `now` (09 §4). */
export function indexWindow(now: number, pastYears = 2, futureYears = 2): Span {
  return { start: addYears(now, -pastYears), end: addYears(now, futureYears) }
}
