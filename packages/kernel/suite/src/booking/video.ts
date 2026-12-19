import { joinPaths, type VideoBooking, type VideoMeeting, VideoProviderError } from 'haraka/core'
import type { JCal, JCalComponent, JCalValue, JSCalendarEvent } from '#groupware'

/** How long before a booking starts, and after it ends, a guest may join its video call. */
export const JOIN_EARLY_MS = 15 * 60_000
export const JOIN_LATE_MS = 60 * 60_000

/** The CalendarEvent property that asks for a video call on an event (`true`) or drops it (`false`); never stored. */
export const VIDEO_PROPERTY = 'harakamail.com:video'

/** The slug the routes of event meetings sit under: shorter than any page's slug (`LIMITS.slugMin`), so no page holds it. */
export const EVENT_SLUG = 'ev'

const HOST_URL = /^(https?:\/\/[^/]+)\/book\/([^/]+)\/h\/([^/]+)$/

/** The event's video call: the host URL (the owner's calendar joins as host), or null for a booking without one. */
export function videoOf(event: JSCalendarEvent): string | null {
  const video = (event.virtualLocations as Record<string, { uri?: unknown }> | undefined)?.video
  return typeof video?.uri === 'string' ? video.uri : null
}

/** The host URL of an event's meeting (`EventMeetings.mint`); null for an event without one, and for a booking's. */
export function eventMeetingOf(event: JSCalendarEvent): string | null {
  const host = videoOf(event)
  const m = host === null ? null : HOST_URL.exec(host)
  return m?.[2] === EVENT_SLUG ? host : null
}

/** The guest's join URL of a booking's host URL: the same token on the guest route. Null for any other URL. */
export function guestVideoUrl(host: string): string | null {
  const m = HOST_URL.exec(host)
  return m ? `${m[1]}/book/${m[2]}/j/${m[3]}` : null
}

const swapped = (v: JCalValue, swaps: readonly (readonly [string, string])[]): JCalValue => {
  if (typeof v === 'string') return swaps.reduce((s, [host, guest]) => s.replaceAll(host, guest), v)
  if (Array.isArray(v)) return v.map((x) => swapped(x, swaps))
  return v
}

/**
 * The iTIP data for a guest: each booking host URL (an event's CONFERENCE) is its guest URL wherever it appears, in
 * the description too. What leaves the server toward a guest never holds the owner's host link.
 */
export function withGuestVideoLinks(ical: JCal): JCal {
  const swaps: [string, string][] = []
  const find = (c: JCalComponent): void => {
    for (const [name, , , value] of c[1]) {
      const guest = name === 'conference' && typeof value === 'string' ? guestVideoUrl(value) : null
      if (guest !== null) swaps.push([value as string, guest])
    }
    for (const sub of c[2]) find(sub)
  }
  find(ical)
  if (swaps.length === 0) return ical
  const walk = (c: JCalComponent): JCalComponent => [
    c[0],
    c[1].map(([name, params, type, ...values]) => [name, params, type, ...values.map((v) => swapped(v, swaps))]),
    c[2].map(walk),
  ]
  return walk(ical)
}

const samePath = (given: string, wanted: string): boolean => {
  if (!given.startsWith('/') || given.startsWith('//')) return false
  const url = new URL(given, 'https://book.invalid')
  return url.origin === 'https://book.invalid' && url.pathname === wanted
}

/**
 * The provider's paths for `booking`, which must be the two routes core serves for it: a visitor's invitation carries
 * them, so a provider cannot send a visitor to another origin.
 */
export function checkedMeeting(booking: VideoBooking, meeting: VideoMeeting): VideoMeeting {
  const paths = joinPaths(booking.slug, booking.token)
  if (!samePath(meeting.hostPath, paths.hostPath) || !samePath(meeting.guestPath, paths.guestPath))
    throw new VideoProviderError(
      'unavailable',
      `the provider's join paths are not ${paths.guestPath} and ${paths.hostPath}`,
    )
  return meeting
}

/** An absolute http(s) URL safe for a Location header: no other scheme, no whitespace or control character. */
export function httpUrl(s: unknown): s is string {
  if (typeof s !== 'string') return false
  // a header value must hold no whitespace or control character (a split response)
  if ([...s].some((c) => c.charCodeAt(0) <= 0x20 || c.charCodeAt(0) === 0x7f)) return false
  try {
    const url = new URL(s)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}
