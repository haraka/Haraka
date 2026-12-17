import { randomBytes } from 'node:crypto'
import type { Cancellable } from 'haraka/core'
import { BookingError, type BookingEngine } from './engine.ts'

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
}

const respond = (status: number, body: ConstructorParameters<typeof Response>[0], extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { ...HEADERS, 'cache-control': 'no-store', ...extra } })

const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  respond(status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8', ...extra })

/** One answer for a missing page, a disabled one, a refused owner and a bad token: none tells the others apart. */
const notFound = (asJson: boolean) =>
  asJson
    ? json(404, { error: 'not-found' })
    : respond(
        404,
        '<!doctype html><html lang="en"><meta charset="utf-8"><title>Not found</title><p>This booking page does not exist.</p></html>',
        { 'content-type': 'text/html; charset=utf-8' },
      )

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
 * `book`, `info`, `cancel`, `reschedule`) plus the booking as `event.ics`. Anything unknown is the same 404.
 */
export function bookingHandler(o: BookingHttpOptions) {
  const prefix = o.prefix ?? '/book'
  return async (request: Request, signal: Cancellable | undefined, ip: string | null): Promise<Response> => {
    const url = new URL(request.url)
    const parts = url.pathname.slice(prefix.length).split('/').slice(1)
    const engine = o.engine()
    const [slug = '', ...rest] = parts
    const asJson = rest.length > 0 && rest.at(-1) !== '' && !(rest[0] === 'b' && rest.length === 2)
    if (!engine || slug === '') return notFound(asJson)
    const who = { ip, base: url.origin }
    const method = request.method
    const page = () => {
      const html = o.page()
      return html
        ? respond(200, html as Uint8Array<ArrayBuffer>, { 'content-type': 'text/html; charset=utf-8' })
        : respond(503, 'the booking page is not built', { 'content-type': 'text/plain', 'retry-after': '5' })
    }
    try {
      if (rest.length === 0 && method === 'GET') return (await engine.page(slug, signal)) ? page() : notFound(false)
      if (rest.length === 1 && rest[0] === 'slots' && method === 'GET') {
        const r = await engine.slots(
          slug,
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
        const b = await engine.book(slug, input as never, who, signal)
        return json(201, { ...b, start: iso(b.start), end: iso(b.end) })
      }
      if (rest[0] === 'b' && rest[1]) {
        const token = rest[1]
        const action = rest.slice(2).join('/')
        if (action === '' && method === 'GET') {
          await engine.booking(slug, token, who.base, signal)
          return page()
        }
        if (action === 'info' && method === 'GET') {
          const r = await engine.booking(slug, token, who.base, signal)
          return json(200, {
            page: r.page,
            booking: { ...r.booking, start: iso(r.booking.start), end: iso(r.booking.end) },
          })
        }
        if (action === 'event.ics' && method === 'GET') {
          const r = await engine.booking(slug, token, who.base, signal)
          return respond(200, r.ics as Uint8Array<ArrayBuffer>, {
            'content-type': 'text/calendar; charset=utf-8',
            'content-disposition': `attachment; filename="${slug}.ics"`,
          })
        }
        if (action === 'cancel' && method === 'POST') {
          await engine.cancel(slug, token, who, signal)
          return json(200, { cancelled: true })
        }
        if (action === 'reschedule' && method === 'POST') {
          const input = await body(request)
          if (!input) return json(400, { error: 'invalid', field: 'body' })
          const b = await engine.reschedule(slug, token, String(input.start), who, signal)
          return json(200, { ...b, start: iso(b.start), end: iso(b.end) })
        }
      }
      return notFound(asJson)
    } catch (err) {
      if (!(err instanceof BookingError)) throw err
      if (err.code === 'not-found') return notFound(asJson)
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
