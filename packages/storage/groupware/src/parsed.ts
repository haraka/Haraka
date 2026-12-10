import type { JCal, VCardDocument } from './content-line.ts'
import type { ItipMethodName, JSCalendarEvent, LocalDateTime } from './jscalendar.ts'
import type { Card, CardKind } from './jscontact.ts'

export type CollectionKind = 'calendar' | 'addressbook'

/** The component type of a calendar object resource (RFC 4791 §4.1: one per resource, VTIMEZONE aside). */
export type CalendarComponent = 'VEVENT' | 'VTODO' | 'VJOURNAL' | 'VFREEBUSY'

/** RFC 5545 §3.2.9 FBTYPE of an instance; `FREE` for TRANSP:TRANSPARENT and cancelled instances. */
export type FreeBusyType = 'BUSY' | 'BUSY-TENTATIVE' | 'BUSY-UNAVAILABLE' | 'FREE'

/** A UTC interval in epoch milliseconds, `[start, end)`. */
export interface Span {
  readonly start: number
  readonly end: number
}

/**
 * One instance inside the index window. Times follow RFC 4791 §9.9: a VEVENT without DTEND/DURATION spans one day
 * (DATE) or zero length (DATE-TIME); a VTODO uses DTSTART/DUE/COMPLETED/CREATED in that order.
 */
export interface InstanceSpan extends Span {
  /** The RECURRENCE-ID as a JSCalendar recurrence id; null for a non-recurring object. */
  readonly recurrenceId: LocalDateTime | null
  /** From an overriding component or a `recurrenceOverrides` patch. */
  readonly overridden: boolean
  readonly freeBusy: FreeBusyType
}

export interface RecurrenceSummary {
  /** The RRULE values as written (RFC 5545 §3.3.10). RFC 5545 deprecates several; the expander takes them all. */
  readonly rules: readonly string[]
  readonly rdates: number
  readonly exdates: number
  /** Recurrence ids of overridden or added instances. */
  readonly overrides: readonly LocalDateTime[]
  /** End of the last instance; null when a rule has neither COUNT nor UNTIL. */
  readonly until: number | null
}

export interface AlarmTrigger {
  /** UTC epoch ms. */
  readonly at: number
  /** JSCalendar alert id. */
  readonly alertId: string
  readonly recurrenceId: LocalDateTime | null
  readonly action: 'display' | 'email' | 'audio' | 'procedure' | (string & {})
}

/**
 * The derived index of a calendar object resource: everything `GroupwareStore.query`, free-busy, iMIP matching and the
 * alarm scheduler read without parsing the bytes. Rebuilt from the bytes on write and by `verify`.
 */
export interface CalendarIndex {
  readonly kind: 'calendar'
  readonly uid: string
  readonly component: CalendarComponent
  /**
   * Floating times and all-day (DATE) values have no zone; they are indexed as if UTC. A time-range test on a floating
   * object widens the range by ±14 hours and the caller re-checks it in the calendar's or request's time zone.
   */
  readonly floating: boolean
  /** Start of the first instance; null for a component without time (a VTODO with no dates, a VJOURNAL). */
  readonly start: number | null
  /** End of the last instance; null when unbounded or without time. */
  readonly end: number | null
  readonly recurrence: RecurrenceSummary | null
  /** The UTC range `instances` and `alarms` cover. Outside it the store answers time ranges from `start`/`end` only. */
  readonly window: Span
  /** Ascending by start; RRULEs are clipped to `window`. */
  readonly instances: readonly InstanceSpan[]
  /** Ascending by `at`; inside `window`. */
  readonly alarms: readonly AlarmTrigger[]
  /** Lower-cased ORGANIZER cal-address, if scheduled. */
  readonly organizer: string | null
  /** Lower-cased ATTENDEE cal-addresses of every instance. */
  readonly attendees: readonly string[]
  readonly sequence: number
  readonly status: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED' | 'NEEDS-ACTION' | 'COMPLETED' | 'IN-PROCESS' | null
  /** RFC 6638 §3.2: the resource holds a scheduling object (ORGANIZER set); Schedule-Tag applies. */
  readonly scheduling: boolean
  /** Lower-cased SUMMARY, DESCRIPTION, LOCATION, CATEGORIES and participant names/addresses, newline-separated. */
  readonly text: string
}

export interface CardIndex {
  readonly kind: 'addressbook'
  /** The UID property; for a vCard without one, the object name (RFC 9982 makes JSContact `uid` optional). */
  readonly uid: string
  readonly version: '3.0' | '4.0'
  readonly cardKind: CardKind | (string & {})
  /** FN, or one built from N, ORG or EMAIL when absent. */
  readonly fullName: string
  /** Lower-cased. */
  readonly emails: readonly string[]
  readonly phones: readonly string[]
  /** KIND:group MEMBER URIs and Apple's X-ADDRESSBOOKSERVER-MEMBER. */
  readonly members: readonly string[]
  /** Lower-cased FN, N, NICKNAME, ORG, TITLE, EMAIL, TEL, ADR, NOTE, CATEGORIES, newline-separated. */
  readonly text: string
}

export type ObjectIndex = CalendarIndex | CardIndex

/**
 * What the codec derives from the bytes on write, handed to `GroupwareStore.put` with them. `events` is the
 * JSCalendar form JMAP serves: one main Event with its overrides, or several stand-alone instances sharing the UID
 * (draft-ietf-calext-jscalendar-icalendar §2.1.3); empty for VTODO, VJOURNAL and VFREEBUSY.
 */
export type ParsedObject = ParsedCalendar | ParsedCard

export interface ParsedCalendar {
  readonly kind: 'calendar'
  readonly index: CalendarIndex
  readonly ical: JCal
  readonly events: readonly JSCalendarEvent[]
}

export interface ParsedCard {
  readonly kind: 'addressbook'
  readonly index: CardIndex
  readonly vcard: VCardDocument
  readonly card: Card
}

/** A calendar resource with a METHOD is an iTIP message, never stored in a calendar collection (RFC 4791 §4.1). */
export interface ParsedItip {
  readonly method: ItipMethodName
  readonly ical: JCal
  readonly events: readonly JSCalendarEvent[]
  readonly index: CalendarIndex
}
