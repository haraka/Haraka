import { randomBytes } from 'node:crypto'
import { banKey, parseAddress } from 'haraka/ban'
import {
  type AccountId,
  type Cancellable,
  createServiceRef,
  type KeyValueStore,
  type Logger,
  type Counter,
  type Metrics,
  type VideoBooking,
  type VideoMeeting,
  type VideoProvider,
  type VideoRole,
} from 'haraka/core'
import type {
  Collection,
  GroupwareService,
  GroupwareStore,
  JSCalendarEvent,
  ParsedCalendar,
  RecurrenceExpander,
} from '#groupware'
import { DEFAULT_PRODID, intlTimeZones, type JCalProperty, serializeICalendar } from '#groupware'
import type { StoreService } from '#store'
import { kvLocked } from '../auth/kv-lock.ts'
import type { NotificationInput } from '../jmap/calendars/notification.ts'
import type { Invocation, JmapPrincipal, JmapResponse } from '../jmap/protocol.ts'
import { type Busy, freeSlots, isOffered, type Slot } from './availability.ts'
import { BOOKING_PROPERTY, pageOf, type ScannedInstance, scanCalendars, visitorOf } from './calendar.ts'
import type { BookingPage } from './model.ts'
import { isSlug } from './model.ts'
import { readPage } from './pages.ts'
import type { PageAddress, SlugRegistry } from './registry.ts'
import { macMatches, tokenMac } from './token.ts'
import { checkedMeeting, guestVideoUrl, httpUrl, JOIN_EARLY_MS, JOIN_LATE_MS, videoOf } from './video.ts'
import type { VideoPage, VideoPages } from './video-pages.ts'

const MINUTE = 60_000
const DAY = 86_400_000

export type BookingErrorCode = 'not-found' | 'invalid' | 'taken' | 'rate-limited' | 'too-many' | 'failed'

export class BookingError extends Error {
  override readonly name = 'BookingError'
  readonly code: BookingErrorCode
  /** The input field at fault, for `invalid`. */
  readonly field: string | undefined

  constructor(code: BookingErrorCode, message: string, field?: string) {
    super(message)
    this.code = code
    this.field = field
  }
}

/** A bound of 0 is off. `perIp` and `perPage` count booking, cancelling and rescheduling requests per `windowMs`. */
export interface BookingLimits {
  readonly perIp: number
  readonly perPage: number
  readonly windowMs: number
  /** Bookings one email address may hold on one page that have not ended. */
  readonly openPerEmail: number
}

export const BOOKING_LIMIT_DEFAULTS: BookingLimits = { perIp: 10, perPage: 50, windowMs: 3_600_000, openPerEmail: 3 }

export const INPUT_LIMITS = { name: 200, email: 254, note: 2000 } as const

/** The longest span one slots request may cover. */
export const MAX_SLOT_RANGE_DAYS = 42

export interface BookingEngineOptions {
  readonly store: StoreService
  readonly groupware: GroupwareService
  readonly expander: RecurrenceExpander
  readonly registry: SlugRegistry
  readonly kv: () => KeyValueStore | undefined
  /** The account's owner as JMAP runs for it, when it may publish booking pages; null otherwise. */
  readonly owner: (account: AccountId, signal?: Cancellable) => Promise<JmapPrincipal | null>
  /** `JmapServer.call`: bookings are written and announced (iMIP) as the owner's own JMAP changes. */
  readonly call: (principal: JmapPrincipal, request: unknown, signal?: Cancellable) => Promise<JmapResponse>
  /** `JmapServer.calendarNotification`: the owner learns who booked, moved or cancelled. */
  readonly notification?: (principal: JmapPrincipal, n: NotificationInput) => Promise<unknown>
  /** Queues server mail (`queueSystemMail`), for pages that mail their owner a notice. */
  readonly mail?: (to: string, message: Uint8Array, signal?: Cancellable) => Promise<void>
  /** Signs the visitors' booking links. */
  readonly key: Uint8Array
  /** The server's name: booking UIDs and the notice's sender. */
  readonly hostname: string
  /** The origin of booking links on a request whose host is not one of the server's own names (`publicBase`). */
  readonly publicUrl?: string
  /** The video call provider (`videoProviderRef`), read per booking; absent: pages offer no video. */
  readonly video?: () => VideoProvider | undefined
  /** The pages with video on, for the operator's to-do count. */
  readonly videoPages?: VideoPages
  /** Counts the bookings made without a video call, by reason. */
  readonly metrics?: Metrics
  readonly limits?: Partial<BookingLimits>
  readonly now: () => number
  readonly log: Logger
}

/** What a visitor sees of a page. */
export interface PublicPage {
  readonly slug: string
  readonly title: string
  readonly description: string
  readonly location: string
  readonly duration: number
  readonly timeZone: string
  /** Who the visitor books: the page's `shownAs`, else the owner's display name, else empty. */
  readonly shownAs: string
  /** Bookings get a video call; false while the page asks for none, or no provider is loaded. */
  readonly video: boolean
}

export interface VisitorInput {
  readonly start: string
  readonly name: string
  readonly email: string
  readonly note?: string
}

/** Who asks, as the public HTTP handler sees it. */
export interface Requester {
  readonly ip: string | null
  /** The origin booking links start with (`publicBase`). */
  readonly base: string
}

export interface PublicBooking {
  readonly token: string
  readonly start: number
  readonly end: number
  readonly name: string
  readonly email: string
  readonly note: string
  /** The booking's page and its management link. */
  readonly url: string
  /** Where the visitor joins the video call; null for a booking without one. */
  readonly videoUrl: string | null
}

interface Found {
  readonly id: string
  readonly event: JSCalendarEvent
  readonly start: number
  readonly end: number
}

interface Opened {
  readonly account: AccountId
  readonly page: BookingPage
  readonly owner: JmapPrincipal
}

const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']

const CONTROL = (c: string) => c < ' ' || c === '\u007f'

/** Text a visitor typed: trimmed, without control characters except newlines where `multiline`. */
function cleanText(v: unknown, field: string, max: number, opts: { required: boolean; multiline: boolean }): string {
  if (v !== undefined && typeof v !== 'string') throw new BookingError('invalid', `${field} must be text`, field)
  const s = (v ?? '').trim()
  if (opts.required && s === '') throw new BookingError('invalid', `${field} is required`, field)
  if (s.length > max) throw new BookingError('invalid', `${field} is longer than ${max}`, field)
  for (const c of s)
    if (CONTROL(c) && !(opts.multiline && (c === '\n' || c === '\r' || c === '\t')))
      throw new BookingError('invalid', `${field} has control characters`, field)
  return s
}

function cleanEmail(v: unknown): string {
  const s = cleanText(v, 'email', INPUT_LIMITS.email, { required: true, multiline: false })
  const at = s.lastIndexOf('@')
  const local = s.slice(0, at)
  const domain = s.slice(at + 1)
  const ok =
    at > 0 &&
    local.length <= 64 &&
    domain.includes('.') &&
    !domain.startsWith('.') &&
    !domain.endsWith('.') &&
    ![...s].some((c) => c === ' ' || c === '<' || c === '>' || c === ',' || c === ';' || c === '"' || c === '\\') &&
    !local.includes('@')
  if (!ok) throw new BookingError('invalid', 'email is not an email address', 'email')
  return s
}

/** The wall-clock LocalDateTime of `t` in `zone` (RFC 8984 §1.4.4). */
export function localIn(zone: string, t: number): string {
  return new Date(t + (intlTimeZones.offset(zone, t) as number)).toISOString().slice(0, 19)
}

/** A JMAP user's display name; JMAP falls back to the login, an address, which a visitor never sees. */
const shownName = (p: JmapPrincipal) => (p.name === p.username || p.name.includes('@') ? '' : p.name)

const isUrl = (s: string) => s.startsWith('https://') || s.startsWith('http://')

/** RFC 2047 encoded-word for a header text that is not ASCII. */
const headerText = (s: string) =>
  [...s].every((c) => c >= ' ' && c <= '~') ? s : `=?utf-8?b?${Buffer.from(s).toString('base64')}?=`

const when = (t: number, zone: string) =>
  `${new Date(t).toLocaleString('en-GB', { timeZone: zone, dateStyle: 'full', timeStyle: 'short' })} (${zone})`

/**
 * Public booking pages: a page's free slots, and booking, cancelling and moving through the links its visitors get.
 * Every change is the owner's own JMAP CalendarEvent/set with sendSchedulingMessages, so the event, its iMIP mail and
 * the scheduling limits are the ones the owner's own clients get.
 */
export class BookingEngine {
  readonly #o: BookingEngineOptions
  readonly #limits: BookingLimits
  readonly #now: () => number
  /** Pages already warned about in this process: one warning per page, not one per booking. */
  readonly #warned = new Set<string>()
  readonly #fallbacks: Counter | undefined

  constructor(o: BookingEngineOptions) {
    this.#o = o
    this.#limits = { ...BOOKING_LIMIT_DEFAULTS, ...o.limits }
    this.#now = o.now
    this.#fallbacks = o.metrics?.counter(
      'booking_video_fallbacks_total',
      'Bookings made without a video call because the provider was missing or could not serve one',
      ['reason'],
    )
  }

  /** The origin of booking links for a request on a host that is not one of the server's own names. */
  get publicUrl(): string | undefined {
    return this.#o.publicUrl
  }

  #kv(): KeyValueStore {
    const kv = this.#o.kv()
    if (!kv) throw new BookingError('failed', 'booking pages need the key-value service')
    return kv
  }

  /** A page that answers: it exists, is enabled, and its owner may publish it. Anything else is null, all alike. */
  async #open(at: PageAddress, signal?: Cancellable): Promise<Opened | null> {
    if (!isSlug(at.slug) || !this.#o.registry.available) return null
    const ref = await this.#o.registry.lookup(at, signal)
    if (!ref) return null
    const page = await readPage(this.#o.store, ref.account as AccountId, ref.page, signal)
    if (!page || page.slug !== at.slug || !page.enabled) return null
    const owner = await this.#o.owner(ref.account as AccountId, signal)
    return owner && { account: ref.account as AccountId, page, owner }
  }

  async #required(at: PageAddress, signal?: Cancellable): Promise<Opened> {
    const opened = await this.#open(at, signal)
    if (!opened) throw new BookingError('not-found', 'no such page')
    return opened
  }

  #public({ page, owner }: Opened): PublicPage {
    return {
      slug: page.slug,
      title: page.title,
      description: page.description,
      location: page.location,
      duration: page.duration,
      timeZone: page.timeZone,
      shownAs: page.shownAs || shownName(owner),
      video: page.video && this.#o.video?.() !== undefined,
    }
  }

  async page(at: PageAddress, signal?: Cancellable): Promise<PublicPage | null> {
    const opened = await this.#open(at, signal)
    return opened && this.#public(opened)
  }

  /** Pages that ask for video calls while no provider is registered: the operator's to-do count. */
  async videoPages(signal?: Cancellable): Promise<readonly VideoPage[]> {
    if (this.#o.video?.() !== undefined || !this.#o.videoPages) return []
    const out: VideoPage[] = []
    for (const ref of await this.#o.videoPages.list(signal)) {
      const page = await readPage(this.#o.store, ref.account as AccountId, ref.page, signal)
      if (!page?.video) {
        await this.#o.videoPages.set({ ...ref, video: false }, signal)
        continue
      }
      const owner = await this.#o.owner(ref.account as AccountId, signal)
      if (owner) out.push({ slug: page.slug, owner: owner.username })
    }
    return out
  }

  /** Counts a request against the per-IP and per-page windows; throws `rate-limited` past either. */
  async #admit(ip: string | null, at: PageAddress, signal?: Cancellable): Promise<void> {
    const kv = this.#kv()
    const { perIp, perPage, windowMs } = this.#limits
    const within = async (key: string, limit: number) =>
      limit <= 0 || (await kv.incr(`booking:limit:${key}`, 1, windowMs / 1000, signal)) <= limit
    const client = ip ? parseAddress(ip) : null
    const unit = client && banKey(client)
    // the IP first, so one client over its bound spends none of the page's
    if (
      (unit === null || (await within(`ip:${unit}`, perIp))) &&
      (await within(`page:${at.domain}:${at.slug}`, perPage))
    )
      return
    this.#o.log.warn(`booking: request limit reached for page ${at.slug} of ${at.domain}`)
    throw new BookingError('rate-limited', 'too many requests; try again later')
  }

  /** The owner's calendars, where bookings go, and which count as busy. */
  #calendars(page: BookingPage, all: readonly Collection[]) {
    const calendars = all.filter((c) => c.role !== 'inbox')
    // a page's calendar deleted since: the default one (an account always keeps a calendar)
    const target = (calendars.find((c) => c.id === page.calendarId) ??
      calendars.find((c) => c.role === 'default') ??
      calendars[0]) as Collection
    const counts = new Set<string>(
      page.busyCalendarIds
        ? Object.keys(page.busyCalendarIds)
        : calendars.filter((c) => c.includeInAvailability !== 'none').map((c) => c.id),
    )
    counts.add(target.id)
    return { target, counts }
  }

  async #examine(store: GroupwareStore, o: Opened, range: { start: number; end: number }, signal?: Cancellable) {
    const { target, counts } = this.#calendars(o.page, await store.collections('calendar', signal))
    const instances = await scanCalendars(store, {
      range,
      ownerEmails: o.owner.emails,
      expander: this.#o.expander,
      ...(signal && { signal }),
    })
    const busy: Busy[] = []
    const bookings: ScannedInstance[] = []
    for (const i of instances) {
      const mine = i.page === o.page.id
      if (mine) bookings.push(i)
      if (i.busy && (mine || counts.has(i.collection))) busy.push({ start: i.start, end: i.end, booking: mine })
    }
    return { target, busy, bookings }
  }

  /** The scan range around `[start, end)` that covers buffers and the per-day cap. */
  #around(page: BookingPage, start: number, end: number) {
    const pad = (Math.max(page.bufferBefore, page.bufferAfter) + page.duration) * MINUTE + DAY
    return { start: start - pad, end: end + pad }
  }

  /** Free slots of the page starting in `[from, to)` (default: the next 7 days), at most `MAX_SLOT_RANGE_DAYS` long. */
  async slots(
    at: PageAddress,
    range: { readonly from?: number; readonly to?: number },
    signal?: Cancellable,
  ): Promise<{ readonly page: PublicPage; readonly slots: Slot[] }> {
    const opened = await this.#required(at, signal)
    const now = this.#now()
    const from = Math.max(range.from ?? now, now)
    const to = Math.min(range.to ?? from + 7 * DAY, from + MAX_SLOT_RANGE_DAYS * DAY)
    if (!(to > from)) return { page: this.#public(opened), slots: [] }
    const store = await this.#o.groupware.open(opened.account, signal)
    try {
      const { busy } = await this.#examine(store, opened, this.#around(opened.page, from, to), signal)
      return { page: this.#public(opened), slots: freeSlots(opened.page, now, busy, { start: from, end: to }) }
    } finally {
      await store.close()
    }
  }

  #mac(page: BookingPage, rand: string): string {
    return tokenMac(this.#o.key, page.id, rand)
  }

  #uid = (rand: string) => `booking-${rand}@${this.#o.hostname}`

  /** The booking a token names: the event with its UID on the page's owner's calendars. */
  async #byToken(o: Opened, token: string, store: GroupwareStore, signal?: Cancellable): Promise<Found | null> {
    if (token.length !== 44) return null
    const rand = token.slice(0, 22)
    if (!macMatches(this.#o.key, token.slice(22), o.page.id, rand)) return null
    for await (const page of store.query(
      { kind: 'calendar', collections: null, uid: this.#uid(rand) },
      { parsed: true },
      signal,
    ))
      for (const hit of page) {
        const parsed = hit.parsed as ParsedCalendar
        const event = parsed.events[0] as JSCalendarEvent
        const span = parsed.index.instances[0]
        if (span && pageOf(event) === o.page.id) return { id: hit.id, event, start: span.start, end: span.end }
      }
    return null
  }

  #describe(
    o: Opened,
    b: { readonly start: number; readonly end: number; readonly token: string },
    event: JSCalendarEvent,
    base: string,
  ): PublicBooking {
    const visitor = visitorOf(event, o.owner.emails)
    const mark = (event as unknown as Record<string, Record<string, unknown>>)[BOOKING_PROPERTY]
    return {
      token: b.token,
      start: b.start,
      end: b.end,
      name: visitor?.name ?? '',
      email: visitor?.email ?? '',
      note: typeof mark?.note === 'string' ? mark.note : '',
      url: `${base}/book/${o.page.slug}/b/${b.token}`,
      videoUrl: guestVideoUrl(videoOf(event) ?? ''),
    }
  }

  async booking(at: PageAddress, token: string, base: string, signal?: Cancellable) {
    const opened = await this.#required(at, signal)
    const store = await this.#o.groupware.open(opened.account, signal)
    try {
      const found = await this.#byToken(opened, token, store, signal)
      if (!found) throw new BookingError('not-found', 'no such booking')
      const booking = this.#describe(opened, { ...found, token }, found.event, base)
      return { page: this.#public(opened), booking, ics: this.#ics(opened, this.#uid(token.slice(0, 22)), booking) }
    } finally {
      await store.close()
    }
  }

  /**
   * The booking for the visitor's own calendar (RFC 5545 PUBLISH form): times, title, place and the booking's link. No
   * ORGANIZER or ATTENDEE: the owner's address is in the invitation only, where the visitor replies to it.
   */
  #ics(o: Opened, uid: string, b: PublicBooking): Uint8Array {
    const at = (t: number) => `${new Date(t).toISOString().slice(0, 19)}Z`
    const shown = this.#public(o).shownAs
    const text = (name: string, value: string): JCalProperty => [name, {}, 'text', value]
    const uri = (name: string, value: string): JCalProperty => [name, {}, 'uri', value]
    return serializeICalendar([
      'vcalendar',
      [text('version', '2.0'), text('prodid', DEFAULT_PRODID), text('method', 'PUBLISH')],
      [
        [
          'vevent',
          [
            text('uid', uid),
            ['dtstamp', {}, 'date-time', at(this.#now())],
            ['dtstart', {}, 'date-time', at(b.start)],
            ['dtend', {}, 'date-time', at(b.end)],
            text('summary', shown ? `${o.page.title} with ${shown}` : o.page.title),
            text('description', [o.page.description, b.url].filter((s) => s !== '').join('\n\n')),
            // the visitor's calendar gets the call's guest link; the host's is never in anything sent to them
            ...(b.videoUrl
              ? [text('location', b.videoUrl), uri('url', b.videoUrl)]
              : o.page.location
                ? [text('location', o.page.location)]
                : []),
          ],
          [],
        ],
      ],
    ])
  }

  /** One CalendarEvent/set as the owner; the created or updated event, or a `failed` BookingError. */
  async #set(o: Opened, args: Record<string, unknown>, signal?: Cancellable): Promise<Record<string, unknown>> {
    const principal = { ...o.owner, client: 'Booking page' }
    const res = await this.#o.call(
      principal,
      {
        using: USING,
        methodCalls: [['CalendarEvent/set', { accountId: o.account, sendSchedulingMessages: true, ...args }, 'b']],
      },
      signal,
    )
    const [name, out] = res.methodResponses[0] as Invocation
    const r = out as Record<string, Record<string, unknown> | null>
    const problem = name !== 'CalendarEvent/set' ? out : (r.notCreated ?? r.notUpdated ?? r.notDestroyed)
    if (problem) {
      this.#o.log.error(`booking: writing the event of page ${o.page.slug} failed: ${JSON.stringify(problem)}`)
      throw new BookingError('failed', 'the booking could not be saved')
    }
    return (Object.values(r.created ?? r.updated ?? {})[0] as Record<string, unknown> | null) ?? {}
  }

  /** A page's video call for one booking: null when the page asks for none, or the provider cannot serve one. */
  async #meeting(o: Opened, booking: VideoBooking, signal?: Cancellable): Promise<VideoMeeting | null> {
    if (!o.page.video) return null
    const provider = this.#o.video?.()
    if (!provider) {
      if (!this.#warned.has(o.page.id)) {
        this.#warned.add(o.page.id)
        this.#o.log.warn(`booking: page ${o.page.slug} asks for video calls but no video provider is registered`)
      }
      this.#fallbacks?.inc({ reason: 'no-provider' })
      return null
    }
    try {
      return checkedMeeting(booking, await provider.meeting(booking, signal))
    } catch (err) {
      if (signal?.aborted) throw err
      // a booking never fails because of its video call
      this.#o.log.warn(
        `booking: the video provider ${provider.id} gave page ${o.page.slug} no meeting: ${(err as Error).message}`,
      )
      this.#fallbacks?.inc({ reason: 'unavailable' })
      return null
    }
  }

  #event(
    o: Opened,
    target: Collection,
    start: number,
    uid: string,
    v: { name: string; email: string; note: string },
    link: string,
    hostUrl: string | null,
  ): Record<string, unknown> {
    const { page, owner } = o
    const ownerEmail = owner.emails[0] ?? owner.username
    const description = [
      page.description,
      `Booked by ${v.name} <${v.email}>`,
      v.note ? `Note: ${v.note}` : '',
      ...(hostUrl ? [`Video call: ${hostUrl}`] : []),
      `Cancel or reschedule: ${link}`,
    ]
      .filter((s) => s !== '')
      .join('\n\n')
    const virtual = {
      ...(page.location && isUrl(page.location) ? { v: { '@type': 'VirtualLocation', uri: page.location } } : {}),
      ...(hostUrl ? { video: { '@type': 'VirtualLocation', uri: hostUrl } } : {}),
    }
    const where = {
      ...(page.location && !isUrl(page.location)
        ? { locations: { l: { '@type': 'Location', name: page.location } } }
        : {}),
      ...(Object.keys(virtual).length > 0 ? { virtualLocations: virtual } : {}),
    }
    return {
      calendarIds: { [target.id]: true },
      uid,
      title: `${page.title} (${v.name})`,
      description,
      start: localIn(page.timeZone, start),
      timeZone: page.timeZone,
      duration: `PT${page.duration}M`,
      status: 'confirmed',
      freeBusyStatus: 'busy',
      ...where,
      // the visitor picked the time, so the booking is confirmed at once: both attend, no reply is asked for
      participants: {
        owner: {
          '@type': 'Participant',
          name: owner.name,
          calendarAddress: `mailto:${ownerEmail}`,
          roles: { owner: true, attendee: true },
          participationStatus: 'accepted',
        },
        visitor: {
          '@type': 'Participant',
          name: v.name,
          email: v.email,
          calendarAddress: `mailto:${v.email}`,
          roles: { attendee: true },
          participationStatus: 'accepted',
          expectReply: false,
        },
      },
      [BOOKING_PROPERTY]: { page: page.id, ...(v.note ? { note: v.note } : {}) },
    }
  }

  async #tell(
    o: Opened,
    kind: 'created' | 'updated' | 'destroyed',
    id: string,
    event: Record<string, unknown>,
    b: PublicBooking,
    signal?: Cancellable,
  ) {
    const by = { name: b.name, email: b.email, principalId: null, calendarAddress: `mailto:${b.email}` }
    await this.#o
      .notification?.(o.owner, { changedBy: by, comment: null, type: kind, calendarEventId: id, event })
      .catch((err) => this.#o.log.warn(`booking: notifying ${o.account} failed`, err as Error))
    if (!o.page.notifyOwner || !this.#o.mail) return
    const to = o.owner.emails[0]
    if (!to) return
    const verb = { created: 'New booking', updated: 'Booking moved', destroyed: 'Booking cancelled' }[kind]
    const me = this.#o.hostname
    const now = this.#now()
    const lines = [
      `From: ${headerText(o.page.title)} <MAILER-DAEMON@${me}>`,
      `To: ${to}`,
      `Subject: ${headerText(`${verb}: ${o.page.title} with ${b.name}`)}`,
      `Date: ${new Date(now).toUTCString()}`,
      `Message-ID: <booking.${now}.${randomBytes(6).toString('hex')}@${me}>`,
      'Auto-Submitted: auto-generated',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      `${verb} on your booking page "${o.page.title}".`,
      '',
      `Who: ${b.name} <${b.email}>`,
      `When: ${when(b.start, o.page.timeZone)}`,
      ...(b.note ? ['', 'Note:', b.note] : []),
    ]
    await this.#o
      .mail(to, Buffer.from(`${lines.join('\r\n')}\r\n`), signal)
      .catch((err) => this.#o.log.warn(`booking: the notice to ${to} failed`, err as Error))
  }

  /** Holds the owner's booking lock: two bookings of one owner never check the same free time at once. */
  #locked<T>(o: Opened, fn: () => Promise<T>, signal?: Cancellable): Promise<T> {
    return kvLocked(this.#kv(), `booking:lock:${o.account}`, 30, fn, signal)
  }

  #startOf(v: unknown): number {
    const t = typeof v === 'string' ? Date.parse(v) : Number.NaN
    if (!Number.isFinite(t) || t % MINUTE !== 0)
      throw new BookingError('invalid', 'start must be a UTC date-time', 'start')
    return t
  }

  /** Books `input.start` for the visitor: re-checked under the owner's lock, then the event and its invitation. */
  async book(at: PageAddress, input: VisitorInput, who: Requester, signal?: Cancellable): Promise<PublicBooking> {
    const v = {
      name: cleanText(input.name, 'name', INPUT_LIMITS.name, { required: true, multiline: false }),
      email: cleanEmail(input.email),
      note: cleanText(input.note, 'note', INPUT_LIMITS.note, { required: false, multiline: true }),
    }
    const start = this.#startOf(input.start)
    await this.#admit(who.ip, at, signal)
    const opened = await this.#required(at, signal)
    const { page } = opened
    const rand = randomBytes(16).toString('base64url')
    const token = `${rand}${this.#mac(page, rand)}`
    const link = `${who.base}/book/${page.slug}/b/${token}`
    return this.#locked(
      opened,
      async () => {
        const now = this.#now()
        const store = await this.#o.groupware.open(opened.account, signal)
        let target: Collection
        try {
          const range = this.#around(page, now, now + page.maxDaysAhead * DAY)
          const found = await this.#examine(store, opened, range, signal)
          target = found.target
          const email = v.email.toLowerCase()
          const open = found.bookings.filter(
            (b) => b.end > now && visitorOf(b.event, opened.owner.emails)?.email.toLowerCase() === email,
          )
          if (this.#limits.openPerEmail > 0 && open.length >= this.#limits.openPerEmail)
            throw new BookingError('too-many', `at most ${this.#limits.openPerEmail} open bookings per address`)
          if (!isOffered(page, now, found.busy, start)) throw new BookingError('taken', 'that time is no longer free')
        } finally {
          await store.close()
        }
        const end = start + page.duration * MINUTE
        const meeting = await this.#meeting(
          opened,
          { id: rand, slug: page.slug, token, title: page.title, start, end, timeZone: page.timeZone },
          signal,
        )
        const hostUrl = meeting && `${who.base}${meeting.hostPath}`
        const event = this.#event(opened, target, start, this.#uid(rand), v, link, hostUrl)
        const created = await this.#set(opened, { create: { b: event } }, signal)
        const booking: PublicBooking = {
          token,
          start,
          end,
          ...v,
          url: link,
          videoUrl: hostUrl && guestVideoUrl(hostUrl),
        }
        await this.#tell(opened, 'created', String(created.id), event, booking, signal)
        return booking
      },
      signal,
    )
  }

  async cancel(at: PageAddress, token: string, who: Requester, signal?: Cancellable): Promise<void> {
    await this.#admit(who.ip, at, signal)
    const opened = await this.#required(at, signal)
    const store = await this.#o.groupware.open(opened.account, signal)
    let found: Found | null
    try {
      found = await this.#byToken(opened, token, store, signal)
    } finally {
      await store.close()
    }
    if (!found) throw new BookingError('not-found', 'no such booking')
    await this.#set(opened, { destroy: [found.id] }, signal)
    await this.#tell(
      opened,
      'destroyed',
      found.id,
      found.event as unknown as Record<string, unknown>,
      this.#describe(opened, { ...found, token }, found.event, who.base),
      signal,
    )
  }

  /** Moves the booking to `start`, a slot free apart from the booking itself; the visitor gets the updated REQUEST. */
  async reschedule(
    at: PageAddress,
    token: string,
    start: string,
    who: Requester,
    signal?: Cancellable,
  ): Promise<PublicBooking> {
    const to = this.#startOf(start)
    await this.#admit(who.ip, at, signal)
    const opened = await this.#required(at, signal)
    const { page } = opened
    return this.#locked(
      opened,
      async () => {
        const now = this.#now()
        const store = await this.#o.groupware.open(opened.account, signal)
        let found: Found | null
        try {
          found = await this.#byToken(opened, token, store, signal)
          if (!found) throw new BookingError('not-found', 'no such booking')
          const id = found.id
          const examined = await this.#examine(
            store,
            opened,
            this.#around(page, now, now + page.maxDaysAhead * DAY),
            signal,
          )
          const others = examined.busy.filter(
            (b) => !(b.booking && examined.bookings.some((x) => x.object === id && x.start === b.start)),
          )
          if (!isOffered(page, now, others, to)) throw new BookingError('taken', 'that time is not free')
        } finally {
          await store.close()
        }
        const update = { start: localIn(page.timeZone, to), timeZone: page.timeZone }
        await this.#set(opened, { update: { [found.id]: update } }, signal)
        const moved = this.#describe(
          opened,
          { start: to, end: to + page.duration * MINUTE, token },
          found.event,
          who.base,
        )
        await this.#tell(opened, 'updated', found.id, { ...found.event, ...update }, moved, signal)
        return moved
      },
      signal,
    )
  }

  /**
   * A join link: the provider's URL for a guest inside the booking's window, or for the booking's owner. The link is
   * checked before `who.account()` is asked, so a bad one is the same 404 signed out or not; core never passes a
   * session on.
   */
  async join(
    at: PageAddress,
    token: string,
    role: VideoRole,
    who: Requester & { readonly account: () => Promise<AccountId | null> },
    signal?: Cancellable,
  ): Promise<JoinResult> {
    await this.#admit(who.ip, at, signal)
    const opened = await this.#required(at, signal)
    const store = await this.#o.groupware.open(opened.account, signal)
    let found: Found | null
    try {
      found = await this.#byToken(opened, token, store, signal)
    } finally {
      await store.close()
    }
    if (!found) throw new BookingError('not-found', 'no such booking')
    const page = this.#public(opened)
    if (role === 'host') {
      const account = await who.account()
      if (account === null) return { kind: 'refused', reason: 'signin', page }
      if (account !== opened.account) return { kind: 'refused', reason: 'forbidden', page }
    } else {
      const now = this.#now()
      if (now < found.start - JOIN_EARLY_MS) return { kind: 'refused', reason: 'not-open', page }
      if (now > found.end + JOIN_LATE_MS) return { kind: 'refused', reason: 'ended', page }
    }
    const provider = this.#o.video?.()
    if (!provider) throw new BookingError('failed', 'no video provider is registered')
    const booking: VideoBooking = {
      id: token.slice(0, 22),
      slug: page.slug,
      token,
      title: page.title,
      start: found.start,
      end: found.end,
      timeZone: opened.page.timeZone,
    }
    const url = await provider.join(booking, role, signal).catch((err: unknown) => {
      if (signal?.aborted) throw err
      throw new BookingError('failed', `the video provider ${provider.id} could not join: ${(err as Error).message}`)
    })
    if (!httpUrl(url))
      throw new BookingError('failed', `the video provider ${provider.id} returned no http URL to join`)
    return { kind: 'join', url, page }
  }
}

/** The JMAP service's engine, for the public pages the webmail serves. */
export const bookingEngineRef = createServiceRef<BookingEngine>('booking.engine')

/** Why a join link does not lead on: outside its window, not the owner, or nobody signed in. */
export type VideoRefusal = 'not-open' | 'ended' | 'forbidden' | 'signin'

/** Where a join link leads: the provider's URL, or why this caller may not join. */
export type JoinResult =
  | { readonly kind: 'join'; readonly url: string; readonly page: JoinPage }
  | { readonly kind: 'refused'; readonly reason: VideoRefusal; readonly page: JoinPage }

/** What a refused join link may tell: the meeting's title and who hosts it, both empty when they are not public. */
export type JoinPage = Pick<PublicPage, 'title' | 'shownAs'>
