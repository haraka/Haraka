import type { AccountId, Cancellable } from 'haraka/core'
import type { JSCalendarEvent } from '#groupware'
import { BOOKING_PROPERTY } from '../../booking/calendar.ts'
import type { MeetingEvent } from '../../booking/meetings.ts'
import { eventMeetingOf, VIDEO_PROPERTY } from '../../booking/video.ts'
import { isObject } from '../args.ts'
import { invalidProperties } from '../errors.ts'
import type { JmapPrincipal } from '../protocol.ts'
import { type EventJson, isRecurring } from './event.ts'
import { span } from './time.ts'

/** What CalendarEvent/set needs of the video call service (`EventMeetings`). */
export interface EventVideo {
  /** Calls are on for the user: a provider is loaded and the user's domain allows them. */
  available(principal: JmapPrincipal, signal?: Cancellable): Promise<boolean>
  mint(e: MeetingEvent, base: string, signal?: Cancellable): Promise<string | null>
}

export interface VideoRequest {
  /** The client's `harakamail.com:video`: true to have a call, false or null to drop it, undefined to leave it. */
  readonly asked: unknown
  readonly creating: boolean
  /** The account's owner organizes the event. */
  readonly organizer: boolean
  /** Someone besides the organizer is on it. */
  readonly invitees: boolean
  readonly owner: JmapPrincipal
  readonly account: AccountId
  /** Where a link to this server starts. */
  readonly base: string
  readonly hook: EventVideo | undefined
  readonly signal?: Cancellable
}

const line = (host: string) => `Video call: ${host}`

/**
 * Applies a request for a video call to the event about to be stored (`e`, changed in place): a new event with an
 * invitee gets one unless the client said otherwise. Returns the properties it changed as the client
 * learns them: a removed one is null.
 */
export async function withVideo(e: EventJson, r: VideoRequest): Promise<Record<string, unknown>> {
  if (r.asked !== undefined && r.asked !== null && typeof r.asked !== 'boolean')
    throw invalidProperties([VIDEO_PROPERTY])
  const host = eventMeetingOf(e as unknown as JSCalendarEvent)
  if (isRecurring(e)) {
    if (r.asked === true) throw invalidProperties([VIDEO_PROPERTY], 'recurring events have no video call')
    return host === null ? {} : drop(e, host)
  }
  const preset = r.asked === undefined && r.creating
  // a booking sets its own call, and an event with one keeps it
  const byDefault =
    preset &&
    host === null &&
    !(BOOKING_PROPERTY in e) &&
    r.organizer &&
    r.invitees &&
    (await r.hook?.available(r.owner, r.signal)) === true
  if (r.asked !== true && !byDefault) return r.asked !== undefined && host !== null ? drop(e, host) : {}
  if (host !== null) return {}
  if (!r.organizer) throw invalidProperties([VIDEO_PROPERTY], 'only the organizer can add a video call')
  if (!r.hook || !(await r.hook.available(r.owner, r.signal)))
    throw invalidProperties([VIDEO_PROPERTY], 'video calls are not available')
  const zone = typeof e.timeZone === 'string' ? e.timeZone : 'Etc/UTC'
  const { start, end } = span(String(e.start), zone, e.duration)
  const url = await r.hook.mint(
    {
      account: r.account,
      uid: String(e.uid),
      title: typeof e.title === 'string' ? e.title : '',
      start,
      end,
      timeZone: zone,
    },
    r.base,
    r.signal,
  )
  if (url === null) return {}
  const virtualLocations = isObject(e.virtualLocations) ? e.virtualLocations : {}
  e.virtualLocations = { ...virtualLocations, video: { '@type': 'VirtualLocation', uri: url } }
  e.description = [e.description, line(url)].filter((s) => typeof s === 'string' && s !== '').join('\n\n')
  return { virtualLocations: e.virtualLocations, description: e.description, [VIDEO_PROPERTY]: true }
}

function drop(e: EventJson, host: string): Record<string, unknown> {
  const { video: _, ...rest } = isObject(e.virtualLocations) ? e.virtualLocations : {}
  if (Object.keys(rest).length > 0) e.virtualLocations = rest
  else delete e.virtualLocations
  if (typeof e.description === 'string') {
    const text = [`\n\n${line(host)}`, `${line(host)}\n\n`, line(host)].reduce(
      (t, l) => (t.includes(l) ? t.replace(l, '') : t),
      e.description,
    )
    if (text === '') delete e.description
    else e.description = text
  }
  return { virtualLocations: e.virtualLocations ?? null, description: e.description ?? null, [VIDEO_PROPERTY]: null }
}
