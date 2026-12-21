import { parseEtag, parseEtagList, quoteEtag } from './etag.ts'
import type { ByteRange } from './model.ts'

/*
 * HTTP rules both file protocols share: WebDAV GET/HEAD/PUT and the JMAP download and direct-write routes call these
 * and build no headers of their own (RFC 9110 §13, §14).
 */

/** IMF-fixdate, whole seconds, always GMT (Finder reads every time as UTC). */
export const httpDate = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toUTCString()

/**
 * Epoch ms of an IMF-fixdate or the obsolete RFC 850 form, both ending in `GMT`; null otherwise. The asctime form has
 * no zone and JS would read it as local time, so it counts as malformed.
 */
export function parseHttpDate(text: string): number | null {
  const t = text.trim()
  if (!t.endsWith(' GMT')) return null
  const ms = Date.parse(t)
  return Number.isNaN(ms) ? null : ms
}

export type RangeOutcome =
  | { readonly kind: 'full' }
  | { readonly kind: 'partial'; readonly range: ByteRange }
  /** 416 with `Content-Range: bytes *\/size`. */
  | { readonly kind: 'unsatisfiable' }

const isDigits = (s: string): boolean => s !== '' && [...s].every((c) => c >= '0' && c <= '9')

/**
 * `Range` for a representation of `size` bytes (RFC 9110 §14.2). One `bytes` range only: a header with several ranges,
 * another unit or bad syntax is ignored and the full body goes out, which the RFC allows. A first position past the
 * end, or a suffix of zero bytes, is unsatisfiable. The range is half-open and clamped to the size.
 */
export function parseRange(header: string | null, size: number): RangeOutcome {
  const full: RangeOutcome = { kind: 'full' }
  if (header === null) return full
  const eq = header.indexOf('=')
  if (eq < 0 || header.slice(0, eq).trim().toLowerCase() !== 'bytes') return full
  const spec = header.slice(eq + 1).trim()
  const parts = spec.split('-')
  if (parts.length !== 2) return full
  const first = parts[0] as string
  const last = parts[1] as string
  if (first === '') {
    if (!isDigits(last)) return full
    const suffix = Number(last)
    if (suffix === 0 || size === 0) return { kind: 'unsatisfiable' }
    return { kind: 'partial', range: { start: Math.max(0, size - suffix), end: size } }
  }
  if (!isDigits(first) || (last !== '' && !isDigits(last))) return full
  const start = Number(first)
  if (last !== '' && Number(last) < start) return full
  if (start >= size) return { kind: 'unsatisfiable' }
  const end = last === '' ? size : Math.min(Number(last) + 1, size)
  return { kind: 'partial', range: { start, end } }
}

/** `Content-Range` and `Content-Length` of a response for `outcome` over `size` bytes. */
export function rangeHeaders(outcome: RangeOutcome, size: number): Record<string, string> {
  if (outcome.kind === 'unsatisfiable') return { 'content-range': `bytes */${size}` }
  if (outcome.kind === 'full') return { 'content-length': String(size) }
  const { start, end } = outcome.range
  return { 'content-range': `bytes ${start}-${end - 1}/${size}`, 'content-length': String(end - start) }
}

/** `If-Range` (RFC 9110 §13.1.5): the range applies only when the validator is a strong match of the current one. */
export function ifRangeAllows(
  header: string | null,
  current: { readonly etag: string; readonly modified: number },
): boolean {
  if (header === null) return true
  const trimmed = header.trim()
  if (trimmed.startsWith('"') || trimmed.startsWith('W/')) {
    const tag = parseEtag(trimmed)
    return tag !== null && !tag.weak && tag.value === current.etag
  }
  const date = parseHttpDate(trimmed)
  return date !== null && date === Math.floor(current.modified / 1000) * 1000
}

export interface ConditionalHeaders {
  readonly ifMatch: string | null
  readonly ifNoneMatch: string | null
  readonly ifModifiedSince: string | null
  readonly ifUnmodifiedSince: string | null
}

export type ConditionalOutcome = 'proceed' | 'not-modified' | 'precondition-failed'

/**
 * RFC 9110 §13.2.2 in its order. `current` is null when the resource does not exist. `If-Match` and `If-None-Match` use
 * strong and weak comparison respectively; a malformed header is ignored. A failed `If-None-Match` answers 304 to GET and
 * HEAD and 412 to every other method.
 */
export function evaluateConditions(
  method: string,
  h: ConditionalHeaders,
  current: { readonly etag: string; readonly modified: number } | null,
): ConditionalOutcome {
  const safe = method === 'GET' || method === 'HEAD'
  const seconds = (ms: number) => Math.floor(ms / 1000)
  const ifMatch = h.ifMatch === null ? null : parseEtagList(h.ifMatch)
  if (ifMatch !== null) {
    const held = current !== null && (ifMatch === '*' || ifMatch.some((t) => !t.weak && t.value === current.etag))
    if (!held) return 'precondition-failed'
  } else if (h.ifUnmodifiedSince !== null && current !== null) {
    const date = parseHttpDate(h.ifUnmodifiedSince)
    if (date !== null && seconds(current.modified) > seconds(date)) return 'precondition-failed'
  }
  const ifNoneMatch = h.ifNoneMatch === null ? null : parseEtagList(h.ifNoneMatch)
  if (ifNoneMatch !== null) {
    const hit = current !== null && (ifNoneMatch === '*' || ifNoneMatch.some((t) => t.value === current.etag))
    if (hit) return safe ? 'not-modified' : 'precondition-failed'
  } else if (safe && h.ifModifiedSince !== null && current !== null) {
    const date = parseHttpDate(h.ifModifiedSince)
    if (date !== null && seconds(current.modified) <= seconds(date)) return 'not-modified'
  }
  return 'proceed'
}

/** WHATWG MIME Sniffing §4.6 JavaScript MIME type essences. */
const JAVASCRIPT_ESSENCES: ReadonlySet<string> = new Set([
  'application/javascript',
  'application/ecmascript',
  'application/x-javascript',
  'application/x-ecmascript',
  'text/javascript',
  'text/ecmascript',
  'text/x-javascript',
  'text/x-ecmascript',
  'text/jscript',
  'text/livescript',
  ...[0, 1, 2, 3, 4, 5].flatMap((n) => [`application/javascript1.${n}`, `text/javascript1.${n}`]),
])

const TOKEN_CHARS = "!#$%&'*+-.^_`|~"
const isTokenChar = (c: string): boolean =>
  (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || TOKEN_CHARS.includes(c)

/** `type/subtype` with token characters on both sides (RFC 9110 §8.3.1). */
function isEssence(essence: string): boolean {
  const parts = essence.split('/')
  return parts.length === 2 && parts.every((p) => p !== '' && [...p].every(isTokenChar))
}

/**
 * The type a download is served with. A name the client stored cannot smuggle a header: anything that is not a
 * well-formed media type, and every JavaScript type (which `nosniff` would let run), becomes `application/octet-stream`.
 */
export function safeMediaType(mediaType: string | null): string {
  const fallback = 'application/octet-stream'
  if (mediaType === null) return fallback
  const essence = (mediaType.split(';')[0] as string).trim().toLowerCase()
  if (!isEssence(essence) || JAVASCRIPT_ESSENCES.has(essence)) return fallback
  return [...mediaType].some((c) => c < ' ' || c === '\x7f') ? fallback : mediaType
}

/** RFC 6266 / RFC 8187: an ASCII fallback for old clients and the exact name as `filename*`. */
export function contentDisposition(name: string): string {
  const fallback = [...name]
    .map((c) => (c >= ' ' && c <= '~' && c !== '"' && c !== '\\' && c !== '%' ? c : '_'))
    .join('')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

export interface DownloadInfo {
  readonly name: string
  readonly mediaType: string | null
  /** The file's validator (`fileEtag`), unquoted; null for a download that has none. */
  readonly etag: string | null
  /** Content time, ms. */
  readonly modified: number | null
}

/**
 * The response headers of every file download, WebDAV and JMAP. Uploaded files are served from the mail origin, so the
 * response must never render them there: `attachment`, a sandbox that also blocks scripts when the bytes are opened as
 * a page, `nosniff`, and `same-origin` resource policy. Lower-case names; `Content-Length` and `Content-Range` come from
 * `rangeHeaders`.
 */
export function downloadHeaders(info: DownloadInfo): Record<string, string> {
  return {
    'content-type': safeMediaType(info.mediaType),
    'content-disposition': contentDisposition(info.name),
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'private, no-cache',
    'accept-ranges': 'bytes',
    ...(info.etag !== null && { etag: quoteEtag(info.etag) }),
    ...(info.modified !== null && { 'last-modified': httpDate(info.modified) }),
  }
}
