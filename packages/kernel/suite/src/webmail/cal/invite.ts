import { addressKey } from 'haraka/idna/display'
import { authenticates } from '../../dav/scheduling/auth-results.ts'
import { authservId } from 'haraka/mailauth/authserv'
import type { JmapClient } from '../jmap/client.ts'
import { CAPABILITY, type Email, type EmailBodyPart } from '../jmap/types.ts'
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
    (x) =>
      x.calendarAddress !== undefined && addressKey(x.calendarAddress) === addressKey(e.organizerCalendarAddress ?? ''),
  )
  if (p?.name && address) return `${p.name} <${address}>`
  return address ?? null
}

/** Every Authentication-Results field of a message, topmost first (RFC 8621 §4.1.3). */
export const AUTH_RESULTS = 'header:Authentication-Results:all'

/**
 * The topmost Authentication-Results field, when one of `trusted` wrote it (RFC 8601 §5): this server adds its own on
 * top of every message it accepts and renames any other claiming its authserv-id to Original-Authentication-Results; a
 * field another host wrote says nothing.
 */
export function trustedAuthResults(email: Email, trusted: readonly string[]): string | null {
  const top = email[AUTH_RESULTS]?.[0]
  return top !== undefined && trusted.includes(authservId(top)) ? top : null
}

/** The authserv-ids the server's readers trust (the webmail capability), lower case; none from another server. */
export function trustedAuthservIds(client: JmapClient): readonly string[] {
  const cap = client.hasCapability(CAPABILITY.webmail) ? client.session.capabilities[CAPABILITY.webmail] : undefined
  return (cap as { authservIds?: readonly string[] } | undefined)?.authservIds ?? []
}

/** Who sent an invitation: the From address, lower-cased, and whether this server authenticated its domain. */
export interface InviteSender {
  readonly from: string
  readonly authenticated: boolean
}

/** The sender of the message an invitation came in. */
export function inviteSender(email: Email, trusted: readonly string[]): InviteSender {
  const from = addressKey(email.from?.[0]?.email ?? '')
  const ours = trustedAuthResults(email, trusted)
  const domain = from.slice(from.lastIndexOf('@') + 1)
  return { from, authenticated: from.includes('@') && ours !== null && authenticates(ours, domain) }
}

/**
 * Whether an invitation may change or cancel the stored copy of its event: it comes from that event's organizer, and
 * the sender is authenticated (RFC 5546 §6.1, RFC 6047 §3). Anyone else who knows the UID could rewrite it.
 */
export function fromOrganizer(stored: CalendarEvent, sender: InviteSender): boolean {
  const organizer =
    stored.organizerCalendarAddress && addressKey(stored.organizerCalendarAddress.replace(/^mailto:/i, ''))
  return sender.authenticated && organizer !== undefined && organizer === sender.from
}
