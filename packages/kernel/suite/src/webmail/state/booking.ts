import { collator, currentLocale, formatList, type Locale } from 'haraka/i18n'
import { bookingOwner } from '../booking-owner.i18n.ts'
import { dateFormatter, localeTag } from '../format.ts'
import { DescribedError, JmapError, type JmapClient } from '../jmap/client.ts'
import {
  type BookingCapability,
  CAPABILITY,
  type GetResponse,
  type SetResponse,
  type StateChange,
} from '../jmap/types.ts'
import { Store } from './store.ts'

export const WEEKDAYS = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'] as const
export type Weekday = (typeof WEEKDAYS)[number]

/** A weekday's name in the app's language: `lundi`, `Monday`. 2024-01-01 was a Monday. */
export const weekdayName = (day: Weekday): string =>
  dateFormatter({ weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1 + WEEKDAYS.indexOf(day))))

/** A weekday as a label of its own starts with a capital; inside a sentence it keeps the language's case. */
export function weekdayLabel(day: Weekday): string {
  const name = weekdayName(day)
  return name.charAt(0).toLocaleUpperCase(localeTag()) + name.slice(1)
}

export interface HoursRange {
  readonly start: string
  readonly end: string
}

/** A JMAP BookingPage: what the server stores (`src/booking/model.ts`). */
export interface BookingPage {
  readonly id: string
  readonly slug: string
  /** The mail domain the page lives in; set by the server when the page is made. */
  readonly domain: string
  readonly title: string
  readonly shownAs: string
  readonly description: string
  readonly duration: number
  readonly slotStep: number
  readonly hours: { readonly [d in Weekday]?: readonly HoursRange[] }
  readonly timeZone: string
  readonly minNotice: number
  readonly maxDaysAhead: number
  readonly bufferBefore: number
  readonly bufferAfter: number
  readonly maxPerDay: number | null
  readonly location: string
  readonly busyCalendarIds: Readonly<Record<string, true>> | null
  readonly calendarId: string | null
  readonly notifyOwner: boolean
  readonly enabled: boolean
  /** Bookings get a video call through the provider the server has loaded. */
  readonly video: boolean
  /** The language of the page and of what its visitors receive; empty: the visitor's own. */
  readonly language: '' | Locale
}

export type BookingPageInput = Omit<BookingPage, 'id' | 'domain'>

/** An upcoming booking (JMAP `Booking`): an event a page made. */
export interface Booking {
  readonly id: string
  readonly pageId: string
  readonly calendarId: string
  readonly title: string
  readonly start: string
  readonly end: string
  readonly name: string
  readonly email: string
  readonly note: string
  /** Where the owner joins the video call; null for a booking without one. */
  readonly hostUrl: string | null
}

/** A page's address from its title: lower case, words joined by hyphens, at most 64 characters. */
export function slugFrom(title: string): string {
  const words: string[] = []
  let word = ''
  for (const c of title.normalize('NFKD').toLowerCase()) {
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) word += c
    // NFKD leaves an accent as a combining mark after its letter
    else if (c >= '\u0300' && c <= '\u036f') continue
    else if (word) {
      words.push(word)
      word = ''
    }
  }
  if (word) words.push(word)
  return words.join('-').slice(0, 64).replace(/-$/, '')
}

/** A new page's settings: weekdays 9 to 5 in the user's zone, 30 minutes, 4 hours' notice, 60 days ahead. */
export function newPage(zone: string): BookingPageInput {
  return {
    slug: '',
    title: '',
    shownAs: '',
    description: '',
    duration: 30,
    slotStep: 30,
    hours: Object.fromEntries(['mo', 'tu', 'we', 'th', 'fr'].map((d) => [d, [{ start: '09:00', end: '17:00' }]])),
    timeZone: zone,
    minNotice: 240,
    maxDaysAhead: 60,
    bufferBefore: 0,
    bufferAfter: 0,
    maxPerDay: null,
    location: '',
    busyCalendarIds: null,
    calendarId: null,
    notifyOwner: false,
    enabled: true,
    video: false,
    language: '',
  }
}

const PROPERTY_WORDS = {
  slug: 'property.slug',
  title: 'property.title',
  shownAs: 'property.shownAs',
  hours: 'property.hours',
  timeZone: 'property.timeZone',
  duration: 'property.duration',
  slotStep: 'property.slotStep',
  minNotice: 'property.minNotice',
  maxDaysAhead: 'property.maxDaysAhead',
  bufferBefore: 'property.bufferBefore',
  bufferAfter: 'property.bufferAfter',
  maxPerDay: 'property.maxPerDay',
} as const

const propertyWord = (property: string): string =>
  Object.hasOwn(PROPERTY_WORDS, property)
    ? bookingOwner.t(PROPERTY_WORDS[property as keyof typeof PROPERTY_WORDS])
    : property

function check(res: SetResponse<unknown>, id: string): void {
  const err = res.notCreated?.[id] ?? res.notUpdated?.[id] ?? res.notDestroyed?.[id]
  if (err === undefined) return
  const props = err.properties
  if (err.type === 'invalidProperties' && props?.includes('slug') && /another/.test(err.description ?? ''))
    throw new JmapError(err.type, bookingOwner.t('error.addressTaken'))
  if (err.type === 'invalidProperties' && props?.length)
    throw new JmapError(
      err.type,
      bookingOwner.t('error.check', { properties: formatList(currentLocale(), props.map(propertyWord)) }),
    )
  const Refusal = err.type === 'overQuota' || err.type === 'forbidden' ? DescribedError : JmapError
  throw new Refusal(err.type, err.description ?? err.type)
}

/** The user's booking pages and their upcoming bookings (the events they made). */
export class BookingModel {
  readonly store = new Store<{ readonly pages: readonly BookingPage[]; readonly bookings: readonly Booking[] }>({
    pages: [],
    bookings: [],
  })
  readonly #client: JmapClient
  #state: string | null = null

  constructor(client: JmapClient) {
    this.#client = client
  }

  get supported(): boolean {
    if (!this.#client.hasCapability(CAPABILITY.booking)) return false
    return (this.#client.session.capabilities[CAPABILITY.booking] as BookingCapability).pages !== false
  }

  /** Where the user's new pages are served: their mail domain's `/book/`. */
  get baseUrl(): string {
    return (this.#client.session.capabilities[CAPABILITY.booking] as BookingCapability).url
  }

  /** Where the pages of `domain` are served, on the scheme and port of `baseUrl`. */
  baseFor(domain: string): string {
    const url = new URL(this.baseUrl)
    url.hostname = domain
    return `${url.origin}${url.pathname}`
  }

  /** The video call provider the server has loaded (`VideoProvider.id`); null when pages offer no video. */
  get videoProvider(): string | null {
    return (this.#client.session.capabilities[CAPABILITY.booking] as BookingCapability).videoProvider ?? null
  }

  link(page: Pick<BookingPage, 'slug' | 'domain'>): string {
    return `${this.baseFor(page.domain)}${page.slug}`
  }

  async load(): Promise<void> {
    if (!this.supported) return
    const [pages, bookings] = await Promise.all([
      this.#client.call<GetResponse<BookingPage>>('BookingPage/get', { ids: null }),
      this.#client.call<GetResponse<Booking>>('Booking/get', { ids: null }),
    ])
    this.#state = pages.state
    this.store.set({
      pages: pages.list.toSorted((a, b) => collator(currentLocale()).compare(a.title, b.title)),
      bookings: bookings.list.toSorted((a, b) => a.start.localeCompare(b.start)),
    })
  }

  async create(input: BookingPageInput): Promise<BookingPage> {
    const res = await this.#client.call<SetResponse<BookingPage>>('BookingPage/set', { create: { p: input } })
    check(res, 'p')
    await this.load()
    return this.store.get().pages.find((p) => p.id === res.created?.p?.id) as BookingPage
  }

  async update(id: string, patch: Partial<BookingPageInput>): Promise<void> {
    check(await this.#client.call<SetResponse<BookingPage>>('BookingPage/set', { update: { [id]: patch } }), id)
    await this.load()
  }

  async destroy(id: string): Promise<void> {
    check(await this.#client.call<SetResponse<BookingPage>>('BookingPage/set', { destroy: [id] }), id)
    await this.load()
  }

  /** Another device changed the pages, or a calendar changed (a booking came in). */
  async applyChange(change: StateChange): Promise<void> {
    if (this.#state === null) return
    const changed = change.changed[this.#client.ownAccountId]
    if (
      changed &&
      ((changed.BookingPage !== undefined && changed.BookingPage !== this.#state) ||
        changed.CalendarEvent !== undefined)
    )
      await this.load()
  }
}
