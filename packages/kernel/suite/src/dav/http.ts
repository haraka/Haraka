import { type CollectionKind, type Etag, GroupwareError } from '#groupware'
import { NS } from './privileges.ts'
import { clark, serializeXml, type XmlElement, type XmlNode, x } from './xml.ts'

export const D = (local: string): string => clark(NS.dav, local)
export const CARD = (local: string): string => clark(NS.carddav, local)
export const CAL = (local: string): string => clark(NS.caldav, local)
export const CS = (local: string): string => clark(NS.calendarserver, local)

const REASONS: Readonly<Record<number, string>> = {
  200: 'OK',
  201: 'Created',
  204: 'No Content',
  207: 'Multi-Status',
  301: 'Moved Permanently',
  304: 'Not Modified',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  412: 'Precondition Failed',
  413: 'Content Too Large',
  415: 'Unsupported Media Type',
  424: 'Failed Dependency',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  507: 'Insufficient Storage',
}

export const statusLine = (status: number): string => `HTTP/1.1 ${status} ${REASONS[status] ?? ''}`.trimEnd()

/**
 * A request that ends in an HTTP error; `condition` is the RFC 4918 §16 precondition/postcondition element sent in a
 * DAV:error body.
 */
export class DavError extends Error {
  readonly status: number
  readonly condition: XmlElement | null
  readonly headers: Readonly<Record<string, string>>

  constructor(status: number, condition: XmlElement | string | null = null, headers: Record<string, string> = {}) {
    super(`${status}${condition === null ? '' : ` ${typeof condition === 'string' ? condition : condition.name}`}`)
    this.status = status
    this.condition = typeof condition === 'string' ? x(condition) : condition
    this.headers = headers
  }
}

export const XML_TYPE = 'application/xml; charset=utf-8'

export function xmlResponse(status: number, body: XmlElement, headers: Record<string, string> = {}): Response {
  return new Response(serializeXml(body), { status, headers: { 'content-type': XML_TYPE, ...headers } })
}

export function errorResponse(err: DavError): Response {
  if (err.condition === null) return new Response(null, { status: err.status, headers: err.headers })
  return xmlResponse(err.status, x(D('error'), {}, err.condition), err.headers)
}

/** The namespace of a kind's preconditions: CARDDAV for address books, CALDAV for calendars. */
const kindNs = (kind: CollectionKind) => (kind === 'addressbook' ? CARD : CAL)

/** Maps a store error to its DAV status and precondition (errors.ts); anything else is rethrown. */
export function fromGroupwareError(err: unknown, kind: CollectionKind, conflictHref: string | null = null): DavError {
  if (!(err instanceof GroupwareError)) throw err
  const k = kindNs(kind)
  switch (err.code) {
    case 'GW_NO_COLLECTION':
    case 'GW_NO_OBJECT':
      return new DavError(404)
    case 'GW_EXISTS':
      return new DavError(405)
    case 'GW_PRECONDITION':
      return new DavError(412)
    case 'GW_UID_CONFLICT':
      return new DavError(
        403,
        x(k('no-uid-conflict'), {}, conflictHref === null ? null : x(D('href'), {}, conflictHref)),
      )
    case 'GW_INVALID_DATA':
      if (kind === 'addressbook') return new DavError(403, k('valid-address-data'))
      return new DavError(
        403,
        err.reason === 'syntax' || err.reason === 'version'
          ? k('valid-calendar-data')
          : k('valid-calendar-object-resource'),
      )
    case 'GW_UNSUPPORTED':
      return new DavError(403, kind === 'addressbook' ? k('supported-address-data') : k('supported-calendar-component'))
    case 'GW_TOO_BIG':
      return new DavError(403, k('max-resource-size'))
    case 'GW_OVER_QUOTA':
      return new DavError(507, D('quota-not-exceeded'))
    case 'GW_LIMIT':
      return new DavError(507)
    case 'GW_FORBIDDEN':
    case 'GW_NO_PERMISSION':
      return new DavError(403)
    case 'GW_UNAVAILABLE':
      return new DavError(503, null, { 'retry-after': '30' })
    case 'GW_BUSY':
      return new DavError(503, null, { 'retry-after': '1' })
    case 'GW_CORRUPT':
      return new DavError(500)
  }
}

export const quoteEtag = (etag: Etag): string => `"${etag}"`

/**
 * An If-Match / If-None-Match header (RFC 9110 §13.1.1, §13.1.2): `*`, or the entity tags listed. Weak tags are kept
 * with their `W/` so a strong comparison never matches them.
 */
export type EtagCondition = '*' | readonly string[]

export function parseEtagList(header: string | null): EtagCondition | null {
  if (header === null) return null
  const v = header.trim()
  if (v === '*') return '*'
  const tags = v.match(/(?:W\/)?"[^"]*"/g)
  if (!tags) throw new DavError(400)
  return tags.map((t) => (t.startsWith('W/') ? t : t.slice(1, -1)))
}

/** RFC 4918 §10.2: `0`, `1` or `infinity`; null when absent. */
export function parseDepth(header: string | null): '0' | '1' | 'infinity' | null {
  if (header === null) return null
  const v = header.trim().toLowerCase()
  if (v === '0' || v === '1' || v === 'infinity') return v
  throw new DavError(400)
}

/** Reads a body up to `max` bytes; a longer one is 413 (or `tooLarge` when given). */
export async function readBody(request: Request, max: number, tooLarge?: () => DavError): Promise<Uint8Array> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN)
  const fail = tooLarge ?? (() => new DavError(413))
  if (declared > max) throw fail()
  if (request.body === null) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body) {
    size += chunk.byteLength
    if (size > max) throw fail()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** One `DAV:response` of a multistatus. */
export function statusResponse(href: string, status: number, error?: XmlElement): XmlElement {
  return x(
    D('response'),
    {},
    x(D('href'), {}, href),
    x(D('status'), {}, statusLine(status)),
    error && x(D('error'), {}, error),
  )
}

export interface PropStat {
  readonly status: number
  readonly props: readonly XmlElement[]
  readonly error?: XmlElement
}

export function propstatResponse(href: string, propstats: readonly PropStat[]): XmlElement {
  // RFC 4918 §14.24: a response holds a status or propstats; with no properties asked for, the member is just there
  if (!propstats.some((p) => p.props.length)) return statusResponse(href, 200)
  const children: XmlNode[] = [x(D('href'), {}, href)]
  for (const p of propstats)
    if (p.props.length)
      children.push(
        x(
          D('propstat'),
          {},
          x(D('prop'), {}, ...p.props),
          x(D('status'), {}, statusLine(p.status)),
          p.error && x(D('error'), {}, p.error),
        ),
      )
  return x(D('response'), {}, ...children)
}

export const multistatus = (responses: readonly XmlElement[], ...extra: XmlElement[]): Response =>
  xmlResponse(207, x(D('multistatus'), {}, ...responses, ...extra))
