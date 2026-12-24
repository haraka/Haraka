import { randomBytes } from 'node:crypto'
import type { AccountId, Cancellable, Logger, VideoBooking, VideoProvider, VideoRole } from 'haraka/core'
import { createServiceRef } from 'haraka/core'
import type { Locale } from 'haraka/i18n'
import type { GroupwareService, JSCalendarEvent, ParsedCalendar } from '#groupware'
import type { JmapPrincipal } from '../jmap/protocol.ts'
import type { JoinResult } from './engine.ts'
import { problems } from './errors.ts'
import { macMatches, tokenMac } from './token.ts'
import { checkedMeeting, EVENT_SLUG, httpUrl, JOIN_EARLY_MS, JOIN_LATE_MS, videoOf } from './video.ts'

export interface EventMeetingsOptions {
  readonly groupware: GroupwareService
  /** Signs the links; the booking pages' key. */
  readonly key: Uint8Array
  /** The video call provider (`videoProviderRef`), read per call. */
  readonly video: () => VideoProvider | undefined
  /** Whether the user's domain gives new meetings a video call. */
  readonly allowed: (principal: JmapPrincipal, signal?: Cancellable) => Promise<boolean>
  /** The account's owner while the account exists; null once it is gone. */
  readonly owner: (account: AccountId, signal?: Cancellable) => Promise<unknown>
  /** The language of an account's owner (`languageOf.forAccount`), for the call's line in the description; absent: English. */
  readonly language?: (account: AccountId, signal?: Cancellable) => Promise<Locale>
  readonly now: () => number
  readonly log: Logger
}

/** What a meeting is for: the event it belongs to and when it happens. */
export interface MeetingEvent {
  readonly account: AccountId
  readonly uid: string
  readonly title: string
  /** Epoch ms. */
  readonly start: number
  readonly end: number
  readonly timeZone: string
}

/** The longest event UID a meeting link carries. */
const MAX_UID = 255

const encode = (s: string) => Buffer.from(s).toString('base64url')
const decode = (s: string): string | null => {
  const text = Buffer.from(s, 'base64url').toString()
  return encode(text) === s ? text : null
}

/** The page a refused join link shows: nothing of the event. */
const NOBODY = { title: '', shownAs: '', language: '' } as const

/**
 * Video calls on ordinary calendar events: one meeting per event, minted when the event is saved with a video call.
 * The token names the owner's account and the event's UID and is signed with them, so it opens that event only; the
 * event's own host link is what keeps it alive (unticking or deleting the event ends it, a second one is a new
 * token). Joining reads the event's current start and end, so moving it moves the window.
 */
export class EventMeetings {
  readonly #o: EventMeetingsOptions

  constructor(o: EventMeetingsOptions) {
    this.#o = o
  }

  /** A provider is loaded and the user's domain gives new meetings a video call. */
  async available(principal: JmapPrincipal, signal?: Cancellable): Promise<boolean> {
    return this.#o.video() !== undefined && (await this.#o.allowed(principal, signal))
  }

  async language(account: AccountId, signal?: Cancellable): Promise<Locale> {
    return (await this.#o.language?.(account, signal)) ?? 'en'
  }

  /** The event's host URL on `base`; null when the provider cannot serve a meeting, which never fails the event. */
  async mint(e: MeetingEvent, base: string, signal?: Cancellable): Promise<string | null> {
    const provider = this.#o.video()
    if (!provider) return null
    if (base === '' || e.uid.length > MAX_UID) {
      this.#o.log.warn('events: no video call without a public_url, or for a UID this long')
      return null
    }
    const rand = randomBytes(16).toString('base64url')
    const token = `${encode(e.account)}.${encode(e.uid)}.${rand}${tokenMac(this.#o.key, EVENT_SLUG, e.account, e.uid, rand)}`
    const booking: VideoBooking = { id: rand, slug: EVENT_SLUG, token, ...e }
    try {
      return `${base}${checkedMeeting(booking, await provider.meeting(booking, signal)).hostPath}`
    } catch (err) {
      if (signal?.aborted) throw err
      this.#o.log.warn(`events: the video provider ${provider.id} gave an event no meeting: ${(err as Error).message}`)
      return null
    }
  }

  /** The account and UID a token names, when its signature holds. */
  #open(token: string): { account: AccountId; uid: string; rand: string } | null {
    const [a, u, rest, ...more] = token.split('.')
    if (a === undefined || u === undefined || rest?.length !== 44 || more.length > 0) return null
    const account = decode(a)
    const uid = decode(u)
    const rand = rest.slice(0, 22)
    if (account === null || uid === null || !macMatches(this.#o.key, rest.slice(22), EVENT_SLUG, account, uid, rand))
      return null
    return { account: account as AccountId, uid, rand }
  }

  /**
   * A join link: the provider's URL for a guest inside the event's window, or for the calendar's owner. The token and
   * the event are checked before `who.account()` is asked, so a bad link is the same 404 signed out or not.
   */
  async join(
    token: string,
    role: VideoRole,
    who: { readonly account: () => Promise<AccountId | null> },
    signal?: Cancellable,
  ): Promise<JoinResult> {
    const named = this.#open(token)
    if (!named || !(await this.#o.owner(named.account, signal))) throw problems.noMeeting()
    const found = await this.#find(named.account, named.uid, `/book/${EVENT_SLUG}/h/${token}`, signal)
    if (!found) throw problems.noMeeting()
    if (role === 'host') {
      const account = await who.account()
      if (account === null) return { kind: 'refused', reason: 'signin', page: NOBODY }
      if (account !== named.account) return { kind: 'refused', reason: 'forbidden', page: NOBODY }
    } else {
      const now = this.#o.now()
      if (now < found.start - JOIN_EARLY_MS) return { kind: 'refused', reason: 'not-open', page: NOBODY }
      if (now > found.end + JOIN_LATE_MS) return { kind: 'refused', reason: 'ended', page: NOBODY }
    }
    const provider = this.#o.video()
    if (!provider) throw problems.noProvider()
    const booking: VideoBooking = {
      id: named.rand,
      slug: EVENT_SLUG,
      token,
      title: found.title,
      start: found.start,
      end: found.end,
      timeZone: found.timeZone,
    }
    const url = await provider.join(booking, role, signal).catch((err: unknown) => {
      if (signal?.aborted) throw err
      throw problems.providerFailed(provider.id, (err as Error).message)
    })
    if (!httpUrl(url)) throw problems.providerNoUrl(provider.id)
    return { kind: 'join', url, page: NOBODY }
  }

  /** The one-off event with this UID whose host link is `path`: unrecurring and not cancelled. */
  async #find(account: AccountId, uid: string, path: string, signal?: Cancellable) {
    const store = await this.#o.groupware.open(account, signal)
    try {
      for await (const page of store.query({ kind: 'calendar', collections: null, uid }, { parsed: true }, signal))
        for (const hit of page) {
          const parsed = hit.parsed as ParsedCalendar
          const event = parsed.events[0] as JSCalendarEvent
          const span = parsed.index.instances[0]
          const host = videoOf(event)
          if (!span || host === null || event.status === 'cancelled' || event.recurrenceRule !== undefined) continue
          if (!URL.canParse(host) || new URL(host).pathname !== path) continue
          return {
            start: span.start,
            end: span.end,
            title: event.title ?? '',
            timeZone: event.timeZone ?? 'Etc/UTC',
          }
        }
      return null
    } finally {
      await store.close()
    }
  }
}

/** The JMAP service's meetings, for the public join routes the webmail serves. */
export const eventMeetingsRef = createServiceRef<EventMeetings>('booking.meetings')
