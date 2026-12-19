/** The visitor's side of a public booking page (`/book/<slug>`): its address, its API and slots by day. */

export interface PublicPage {
  readonly slug: string
  readonly title: string
  readonly description: string
  readonly location: string
  readonly duration: number
  readonly timeZone: string
  /** Who the visitor books; empty: only the page's title is shown. */
  readonly shownAs: string
  /** The page's bookings get a video call; false while no provider is loaded. */
  readonly video: boolean
}

export interface SlotTime {
  readonly start: string
  readonly end: string
}

export interface Booking {
  readonly start: string
  readonly end: string
  readonly name: string
  readonly email: string
  readonly note: string
  readonly url: string
  /** Where the visitor joins the video call; null for a booking without one. */
  readonly videoUrl: string | null
}

/** `/book/<slug>` or the visitor's own `/book/<slug>/b/<token>`. */
export function parseBookPath(pathname: string): { readonly slug: string; readonly token: string | null } | null {
  const parts = pathname.split('/').filter((p) => p !== '')
  if (parts[0] !== 'book' || !parts[1]) return null
  if (parts.length === 2) return { slug: parts[1], token: null }
  if (parts.length === 4 && parts[2] === 'b' && parts[3]) return { slug: parts[1], token: parts[3] }
  return null
}

/** The calendar day of `iso` in `zone`, `YYYY-MM-DD`. */
export const dayIn = (iso: string, zone: string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(iso),
  )

/** Slots grouped by their day in the visitor's zone, days and times in order. */
export function slotsByDay(slots: readonly SlotTime[], zone: string): [string, SlotTime[]][] {
  const days = new Map<string, SlotTime[]>()
  for (const s of [...slots].sort((a, b) => a.start.localeCompare(b.start))) {
    const day = dayIn(s.start, zone)
    const list = days.get(day)
    if (list) list.push(s)
    else days.set(day, [s])
  }
  return [...days]
}

export interface WeekDay {
  /** `YYYY-MM-DD` in the visitor's zone. */
  readonly day: string
  readonly slots: readonly SlotTime[]
}

/** `day` plus `n` calendar days, `YYYY-MM-DD`. */
export const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/** Seven calendar days from `first`, each with its slots in `zone`. */
export function weekDays(first: string, slots: readonly SlotTime[], zone: string): WeekDay[] {
  const byDay = new Map(slotsByDay(slots, zone))
  return Array.from({ length: 7 }, (_, i) => {
    const day = addDays(first, i)
    return { day, slots: byDay.get(day) ?? [] }
  })
}

/**
 * The span to ask the server for the week from `first`: wide enough for any zone's days (UTC-12 to UTC+14), which
 * `weekDays` then cuts to the visitor's.
 */
export function weekRange(first: string): { readonly from: Date; readonly to: Date } {
  const start = Date.parse(`${first}T00:00:00Z`)
  return { from: new Date(start - 86_400_000), to: new Date(start + 8 * 86_400_000) }
}

/** The browser's zone, else UTC. */
export function visitorZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export class BookingApiError extends Error {
  override readonly name = 'BookingApiError'
  readonly status: number
  readonly code: string
  readonly field: string | undefined

  constructor(status: number, code: string, message: string, field?: string) {
    super(message)
    this.status = status
    this.code = code
    this.field = field
  }
}

const MESSAGES: Readonly<Record<string, string>> = {
  'not-found': 'This booking no longer exists.',
  taken: 'Someone just took that time. Pick another one.',
  'rate-limited': 'Too many requests. Try again later.',
  'too-many': 'You already hold the most bookings this page allows.',
  failed: 'The booking could not be saved. Try again later.',
}

/** The page's JSON API, relative to `base` (`/book/<slug>`). */
export class BookingApi {
  readonly #base: string
  readonly #fetch: typeof fetch

  constructor(base: string, fetcher: typeof fetch = (...a) => fetch(...a)) {
    this.#base = base
    this.#fetch = fetcher
  }

  async #call<T>(path: string, body?: unknown): Promise<T> {
    const res = await this.#fetch(`${this.#base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    const out = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const code = String(out.error ?? 'failed')
      const message =
        code === 'invalid' ? String(out.message ?? 'Check the form.') : (MESSAGES[code] ?? MESSAGES.failed)
      throw new BookingApiError(res.status, code, message as string, out.field as string | undefined)
    }
    return out as T
  }

  slots(from: Date, to: Date): Promise<{ page: PublicPage; slots: SlotTime[] }> {
    return this.#call(`/slots?from=${from.toISOString()}&to=${to.toISOString()}`)
  }

  book(input: { start: string; name: string; email: string; note: string; website: string }): Promise<Booking> {
    return this.#call('/book', input)
  }

  booking(token: string): Promise<{ page: PublicPage; booking: Booking }> {
    return this.#call(`/b/${token}/info`)
  }

  cancel(token: string): Promise<unknown> {
    return this.#call(`/b/${token}/cancel`, {})
  }

  reschedule(token: string, start: string): Promise<Booking> {
    return this.#call(`/b/${token}/reschedule`, { start })
  }
}
