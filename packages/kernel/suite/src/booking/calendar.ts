import type { Cancellable } from 'haraka/core'
import { type Locale, matchLocale } from 'haraka/i18n'
import {
  type CollectionId,
  fbTypeOf,
  GroupwareError,
  type GroupwareStore,
  instancesOf,
  type JSCalendarEvent,
  type ObjectId,
  type ParsedCalendar,
  type RecurrenceExpander,
} from '#groupware'

/**
 * The JSCalendar vendor property (RFC 8984 §3.3) that marks an event as a booking:
 * `{ "page": <page id>, "note"?: <the visitor's note>, "language"?: "en" | "fr-CA" }`. `language` is the visitor's
 * language when they booked; the event's text and the booking's invitation are written in it ({@link bookingLanguage}).
 */
export const BOOKING_PROPERTY = 'harakamail.com:booking'

/** The most instances one event may expand to in a scan; past it the event is busy for the whole range. */
const MAX_INSTANCES = 10_000

export interface ScannedInstance {
  readonly object: ObjectId
  readonly collection: CollectionId
  readonly uid: string
  readonly start: number
  readonly end: number
  readonly event: JSCalendarEvent
  /** The booking page that made it; null for any other event. */
  readonly page: string | null
  /** It makes the owner busy: not cancelled, not transparent, not declined by the owner (RFC 5545 §3.8.2.7). */
  readonly busy: boolean
}

const mailto = (a: unknown) => (typeof a === 'string' && a.toLowerCase().startsWith('mailto:') ? a.slice(7) : String(a))

export function pageOf(event: JSCalendarEvent): string | null {
  const mark = (event as unknown as Record<string, unknown>)[BOOKING_PROPERTY]
  const page = typeof mark === 'object' && mark !== null ? (mark as Record<string, unknown>).page : undefined
  return typeof page === 'string' ? page : null
}

/** The language a booking was made in; null for a booking from before the property, or an event that is no booking. */
export function bookingLanguage(event: JSCalendarEvent): Locale | null {
  const mark = (event as unknown as Record<string, unknown>)[BOOKING_PROPERTY]
  const language = typeof mark === 'object' && mark !== null ? (mark as Record<string, unknown>).language : undefined
  return typeof language === 'string' ? (matchLocale(language) ?? null) : null
}

function busyFor(event: JSCalendarEvent, owner: ReadonlySet<string>): boolean {
  if (fbTypeOf(event) === null) return false
  for (const p of Object.values(event.participants ?? {}))
    if (owner.has(mailto(p.calendarAddress).toLowerCase()) && p.participationStatus === 'declined') return false
  return true
}

/**
 * Every event instance overlapping `range` in the account's calendars (the scheduling inbox excluded), expanded with
 * its recurrences in its calendar's zone. `ownerEmails` decide which participant's PARTSTAT is the owner's.
 */
export async function scanCalendars(
  store: GroupwareStore,
  o: {
    readonly range: { readonly start: number; readonly end: number }
    readonly ownerEmails: readonly string[]
    readonly expander: RecurrenceExpander
    readonly signal?: Cancellable
  },
): Promise<ScannedInstance[]> {
  const owner = new Set(o.ownerEmails.map((e) => e.toLowerCase()))
  const calendars = (await store.collections('calendar', o.signal)).filter((c) => c.role !== 'inbox')
  if (!calendars.length) return []
  const zones = new Map(calendars.map((c) => [c.id, c.timeZone]))
  const out: ScannedInstance[] = []
  const q = { kind: 'calendar', collections: calendars.map((c) => c.id), timeRange: o.range } as const
  for await (const page of store.query(q, { parsed: true }, o.signal))
    for (const hit of page) {
      const parsed = hit.parsed as ParsedCalendar
      const common = { object: hit.id, collection: hit.collection, uid: parsed.index.uid }
      try {
        const zone = zones.get(hit.collection) ?? null
        const all = [...instancesOf(parsed, o.range, zone, o.expander, MAX_INSTANCES)]
        for (const i of all)
          out.push({
            ...common,
            start: i.utcStart,
            end: i.utcEnd,
            event: i.event,
            page: pageOf(i.event),
            busy: busyFor(i.event, owner),
          })
      } catch (err) {
        if (!(err instanceof GroupwareError && err.code === 'GW_LIMIT')) throw err
        const event = parsed.events[0] as JSCalendarEvent
        out.push({ ...common, ...o.range, event, page: null, busy: true })
      }
    }
  return out.sort((a, b) => a.start - b.start)
}

/** The booker: the participant who is not the owner. */
export function visitorOf(
  event: JSCalendarEvent,
  ownerEmails: readonly string[],
): { readonly name: string; readonly email: string } | null {
  const owner = new Set(ownerEmails.map((e) => e.toLowerCase()))
  for (const p of Object.values(event.participants ?? {})) {
    const email = mailto(p.calendarAddress)
    if (!owner.has(email.toLowerCase())) return { name: p.name ?? '', email }
  }
  return null
}
