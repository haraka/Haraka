import { randomBytes } from 'node:crypto'
import {
  type AccountId,
  type Cancellable,
  type LocalDomainOf,
  type OwnHost,
  publicBase,
  type VideoRole,
} from 'haraka/core'
import { BookingError, type BookingEngine, type JoinPage, type JoinResult, type VideoRefusal } from './engine.ts'
import type { EventMeetings } from './meetings.ts'
import { EVENT_SLUG } from './video.ts'

/** The visitor page's policy: its own scripts and styles, JSON to its own origin, nothing framed or framing it. */
export const BOOKING_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ')

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  'content-security-policy': BOOKING_CSP,
} as const

/** The largest booking request body: a name, an address and a note. */
export const MAX_BODY = 16 * 1024

export interface BookingHttpOptions {
  /** Read per request: the JMAP service that owns the engine may start after the webmail. */
  readonly engine: () => BookingEngine | undefined
  /** The visitor app's page; undefined while the webmail is not built. */
  readonly page: () => Uint8Array | undefined
  /** Default `/book`. */
  readonly prefix?: string
  /** The account of a request's web session (`auth.web`), or null signed out; the host join route needs it. */
  readonly session?: (request: Request, signal?: Cancellable) => Promise<AccountId | null>
  /** Where a signed-out host signs in, coming back to `path`; the host join route needs it. */
  readonly signIn?: (path: string) => string
  /** The event meetings behind `/book/ev/…`; undefined while booking is off. */
  readonly meetings?: () => EventMeetings | undefined
  /** The mail domain whose pages a request's host serves; no domain, no page. */
  readonly domainOf: LocalDomainOf
  /** The server's own host names: a request on one gets booking links on its own origin, any other the engine's `publicUrl`. */
  readonly ownHost?: OwnHost
}

const respond = (status: number, body: ConstructorParameters<typeof Response>[0], extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { ...HEADERS, 'cache-control': 'no-store', ...extra } })

const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  respond(status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8', ...extra })

const html = (status: number, title: string, body: string, extra: Record<string, string> = {}) =>
  respond(status, `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>${body}</html>`, {
    'content-type': 'text/html; charset=utf-8',
    ...extra,
  })

/** One answer for a missing page, a disabled one, a refused owner and a bad token: none tells the others apart. */
const notFound = (asJson: boolean) =>
  asJson ? json(404, { error: 'not-found' }) : html(404, 'Not found', '<p>This booking page does not exist.</p>')

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** A join link that does not lead on: no redirect, so nobody learns where the call would be. */
const refused = (reason: VideoRefusal, page: JoinPage) =>
  html(
    403,
    'Video call',
    reason === 'forbidden' || reason === 'signin'
      ? `<p>Only ${esc(page.shownAs || 'its owner')} can host this meeting.</p>`
      : `${page.title ? `<h1>${esc(page.title)}</h1>` : ''}<p>This meeting's video call ${reason === 'not-open' ? 'is not open yet' : 'has ended'}.</p>`,
  )

const unavailable = () =>
  html(503, 'Video call', '<p>The video call could not be started. Try again later.</p>', { 'retry-after': '30' })

const redirect = (location: string) =>
  new Response(null, { status: 302, headers: { ...HEADERS, 'cache-control': 'no-store', location } })

const STATUS: Record<BookingError['code'], number> = {
  'not-found': 404,
  invalid: 400,
  taken: 409,
  'rate-limited': 429,
  'too-many': 429,
  failed: 503,
}

const iso = (t: number) => new Date(t).toISOString()

async function body(request: Request): Promise<Record<string, unknown> | null> {
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.length > MAX_BODY) return null
  try {
    const v = JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const time = (v: string | null) => {
  const t = v === null ? Number.NaN : Date.parse(v)
  return Number.isFinite(t) ? t : undefined
}

/**
 * `/book/<slug>` and the visitor's own `/book/<slug>/b/<token>`: the app's page, and the JSON it talks to (`slots`,
 * `book`, `info`, `cancel`, `reschedule`) plus the booking as `event.ics`. `/book/<slug>/j/<token>` and
 * `/book/<slug>/h/<token>` lead to the video call (a guest, the owner), and `/book/ev/j/<token>` and `/book/ev/h/<token>`
 * to an event's. The request's host picks the mail domain whose page `<slug>` is meant. Anything unknown is the same
 * 404.
 */
export function bookingHandler(o: BookingHttpOptions) {
  const prefix = o.prefix ?? '/book'
  return async (request: Request, signal: Cancellable | undefined, ip: string | null): Promise<Response> => {
    const url = new URL(request.url)
    const parts = url.pathname.slice(prefix.length).split('/').slice(1)
    const engine = o.engine()
    const [slug = '', ...rest] = parts
    const asJson =
      rest.length > 0 &&
      rest.at(-1) !== '' &&
      !((rest[0] === 'b' || rest[0] === 'j' || rest[0] === 'h') && rest.length === 2)
    if (!engine || slug === '') return notFound(asJson)
    const domain = slug === EVENT_SLUG ? '' : await o.domainOf(url.hostname)
    if (domain === null) return notFound(asJson)
    const at = { domain, slug }
    const who = { ip, base: await publicBase(request, engine.publicUrl, o.ownHost) }
    const method = request.method
    const page = () => {
      const html = o.page()
      return html
        ? respond(200, html as Uint8Array<ArrayBuffer>, { 'content-type': 'text/html; charset=utf-8' })
        : respond(503, 'the booking page is not built', { 'content-type': 'text/plain', 'retry-after': '5' })
    }
    try {
      if (rest.length === 0 && method === 'GET') return (await engine.page(at, signal)) ? page() : notFound(false)
      if (rest.length === 1 && rest[0] === 'slots' && method === 'GET') {
        const r = await engine.slots(
          at,
          {
            ...(time(url.searchParams.get('from')) !== undefined && { from: time(url.searchParams.get('from')) }),
            ...(time(url.searchParams.get('to')) !== undefined && { to: time(url.searchParams.get('to')) }),
          },
          signal,
        )
        return json(200, { page: r.page, slots: r.slots.map((s) => ({ start: iso(s.start), end: iso(s.end) })) })
      }
      if (rest.length === 1 && rest[0] === 'book' && method === 'POST') {
        const input = await body(request)
        if (!input) return json(400, { error: 'invalid', field: 'body' })
        // a field people never see: a form filler that fills it gets an answer that books nothing
        if (typeof input.website === 'string' && input.website !== '') {
          const fake = randomBytes(33).toString('base64url').slice(0, 44)
          return json(201, { start: input.start, url: `${who.base}${prefix}/${slug}/b/${fake}` })
        }
        const b = await engine.book(at, input as never, who, signal)
        return json(201, { ...b, start: iso(b.start), end: iso(b.end) })
      }
      // the video call's join links: a guest inside the booking's window, the owner through a web session
      if ((rest[0] === 'j' || rest[0] === 'h') && rest[1] && rest.length === 2 && method === 'GET') {
        const token = rest[1]
        const meetings = slug === EVENT_SLUG ? o.meetings?.() : undefined
        const join = (role: VideoRole, account: () => Promise<AccountId | null>): Promise<JoinResult> =>
          meetings
            ? meetings.join(token, role, { account }, signal)
            : engine.join(at, token, role, { ...who, account }, signal)
        if (rest[0] === 'j') {
          const r = await join('guest', async () => null)
          return r.kind === 'join' ? redirect(r.url) : refused(r.reason, r.page)
        }
        const { session, signIn } = o
        if (!session || !signIn) return notFound(false)
        const r = await join('host', () => session(request, signal))
        if (r.kind === 'join') return redirect(r.url)
        // the link is good, but this browser is signed out: sign in, then come back
        if (r.reason === 'signin') return redirect(signIn(`${url.pathname}${url.search}`))
        return refused(r.reason, r.page)
      }
      if (rest[0] === 'b' && rest[1]) {
        const token = rest[1]
        const action = rest.slice(2).join('/')
        if (action === '' && method === 'GET') {
          await engine.booking(at, token, who.base, signal)
          return page()
        }
        if (action === 'info' && method === 'GET') {
          const r = await engine.booking(at, token, who.base, signal)
          return json(200, {
            page: r.page,
            booking: { ...r.booking, start: iso(r.booking.start), end: iso(r.booking.end) },
          })
        }
        if (action === 'event.ics' && method === 'GET') {
          const r = await engine.booking(at, token, who.base, signal)
          return respond(200, r.ics as Uint8Array<ArrayBuffer>, {
            'content-type': 'text/calendar; charset=utf-8',
            'content-disposition': `attachment; filename="${slug}.ics"`,
          })
        }
        if (action === 'cancel' && method === 'POST') {
          await engine.cancel(at, token, who, signal)
          return json(200, { cancelled: true })
        }
        if (action === 'reschedule' && method === 'POST') {
          const input = await body(request)
          if (!input) return json(400, { error: 'invalid', field: 'body' })
          const b = await engine.reschedule(at, token, String(input.start), who, signal)
          return json(200, { ...b, start: iso(b.start), end: iso(b.end) })
        }
      }
      return notFound(asJson)
    } catch (err) {
      if (!(err instanceof BookingError)) throw err
      if (err.code === 'not-found') return notFound(asJson)
      // a page's own routes answer in the page's shape
      if (err.code === 'failed' && !asJson) return unavailable()
      return json(
        STATUS[err.code],
        {
          error: err.code,
          message: err.message,
          ...(err.field ? { field: err.field } : {}),
        },
        err.code === 'rate-limited' ? { 'retry-after': '600' } : {},
      )
    }
  }
}
