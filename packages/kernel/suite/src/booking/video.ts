import { joinPaths, type VideoBooking, type VideoMeeting, VideoProviderError } from 'haraka/core'
import type { JSCalendarEvent } from '#groupware'

/** How long before a booking starts, and after it ends, a guest may join its video call. */
export const JOIN_EARLY_MS = 15 * 60_000
export const JOIN_LATE_MS = 60 * 60_000

const GUEST_URL = /^(https?:\/\/[^/]+)\/book\/([^/]+)\/j\/([^/]+)$/

/** The event's video call: the guest URL, or null for a booking without one. */
export function videoOf(event: JSCalendarEvent): string | null {
  const video = (event.virtualLocations as Record<string, { uri?: unknown }> | undefined)?.video
  return typeof video?.uri === 'string' ? video.uri : null
}

/** The host's join URL of a booking's guest URL: the same token on the host route. Null for any other URL. */
export function hostVideoUrl(guest: string): string | null {
  const m = GUEST_URL.exec(guest)
  return m ? `${m[1]}/book/${m[2]}/h/${m[3]}` : null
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
