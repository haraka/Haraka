import { alignedField } from '../../dav/scheduling/auth-results.ts'
import type { Email, EmailBodyPart } from '../jmap/types.ts'
import { endOf } from './event-form.ts'
import { DAY_MS, localMs, utcOf, wallOf } from './time.ts'
import type { CalendarEvent } from './types.ts'

const CALENDAR_TYPES = ['text/calendar', 'application/ics']

/** The iCalendar parts of a message (an invitation, RFC 6047): attachments and body alternatives, once each. */
export function calendarParts(email: Email): EmailBodyPart[] {
  const seen = new Set<string>()
  const out: EmailBodyPart[] = []
  for (const p of [...(email.attachments ?? []), ...(email.textBody ?? []), ...(email.htmlBody ?? [])]) {
    const isCalendar = CALENDAR_TYPES.includes(p.type.toLowerCase()) || /\.ics$/i.test(p.name ?? '')
    if (!isCalendar || p.blobId === null || seen.has(p.blobId)) continue
    seen.add(p.blobId)
    out.push(p)
  }
  return out
}

/** When a parsed event happens, as local ms in the display zone (all-day events keep their dates). */
export function eventSpan(e: CalendarEvent, zone: string): { start: number; end: number; allDay: boolean } {
  if (e.showWithoutTime === true)
    return { start: localMs(e.start), end: Math.max(localMs(e.start) + DAY_MS, endOf(e)), allDay: true }
  if (!e.timeZone) return { start: localMs(e.start), end: endOf(e), allDay: false }
  const tz = e.timeZone
  const start = wallOf(utcOf(localMs(e.start), tz), zone)
  return { start, end: wallOf(utcOf(endOf(e), tz), zone), allDay: false }
}

/** The organizer's display: a participant's name and address, or the bare calendar address. */
export function organizerOf(e: CalendarEvent): string | null {
  const address = e.organizerCalendarAddress?.replace(/^mailto:/i, '')
  const p = Object.values(e.participants ?? {}).find(
    (x) => x.calendarAddress?.toLowerCase() === e.organizerCalendarAddress?.toLowerCase(),
  )
  if (p?.name && address) return `${p.name} <${address}>`
  return address ?? null
}

/**
 * Whether a message may update or cancel `stored`, the event with its UID in the calendar (RFC 5546 §3.2, RFC 6047
 * §3): it is from the stored event's organizer, and this server authenticated that From domain. `authResults` are the
 * message's Authentication-Results values top down; only the first is this server's own.
 */
export function fromOrganizer(
  stored: CalendarEvent,
  from: string | undefined,
  authResults: readonly string[],
): boolean {
  const organizer = stored.organizerCalendarAddress?.replace(/^mailto:/i, '').toLowerCase()
  const sender = from?.toLowerCase()
  if (organizer === undefined || sender !== organizer) return false
  return alignedField(authResults[0] ?? '', sender.slice(sender.indexOf('@') + 1))
}
