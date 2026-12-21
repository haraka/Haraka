import { parseEtagList as parseTags, type Precondition } from '#files'
import { DavError } from '../http.ts'

const DAY_MS = 86_400_000

/**
 * `X-OC-Mtime` (rclone `vendor=rclone`): whole Unix seconds in `[0, now + 1 day]`, as ms. Anything else is ignored, so
 * the server's clock stands.
 */
export function requestedMtime(value: string | null, now: number): number | null {
  if (value === null || value === '' || ![...value].every((c) => c >= '0' && c <= '9')) return null
  const ms = Number(value) * 1000
  return Number.isSafeInteger(ms) && ms <= now + DAY_MS ? ms : null
}

/** An RFC 9110 token character. */
const isTokenChar = (c: string): boolean =>
  (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || "!#$%&'*+-.^_`|~".includes(c)

/** `type/subtype` of the request's `Content-Type`, lower-case, parameters dropped (FileNode §5.2); 400 when malformed. */
export function mediaTypeOf(request: Request): string | undefined {
  const header = request.headers.get('content-type')
  if (header === null || header.trim() === '') return undefined
  const essence = (header.split(';')[0] as string).trim().toLowerCase()
  const parts = essence.split('/')
  if (parts.length !== 2 || !parts.every((p) => p !== '' && [...p].every(isTokenChar))) throw new DavError(400)
  return essence
}

/**
 * The sha-256 announced by `Repr-Digest` or `Content-Digest` (RFC 9530), as the hex the blob id is. A header that names
 * no sha-256, or a malformed one, is 400 (draft-ietf-jmap-filenode-22 §5.4).
 */
export function reprDigestOf(request: Request): string | null {
  const header = request.headers.get('repr-digest') ?? request.headers.get('content-digest')
  if (header === null) return null
  for (const item of header.split(',')) {
    const eq = item.indexOf('=')
    if (eq < 0 || item.slice(0, eq).trim().toLowerCase() !== 'sha-256') continue
    const value = item.slice(eq + 1).trim()
    if (value.length < 2 || !value.startsWith(':') || !value.endsWith(':')) throw new DavError(400)
    const bytes = Buffer.from(value.slice(1, -1), 'base64')
    if (bytes.length !== 32) throw new DavError(400)
    return bytes.toString('hex')
  }
  throw new DavError(400)
}

/**
 * If-Match / If-None-Match (RFC 9110 §13.1) of a write against the node it replaces, as the store's `Precondition`.
 * `*` and one strong tag go to the store, which re-checks them in its commit; lists and weak tags are decided here. A
 * malformed list is ignored (RFC 9110 §13.1).
 */
export function preconditionOf(request: Request, current: { readonly etag: string } | null): Precondition {
  const ifMatch = parseTags(request.headers.get('if-match') ?? '')
  const ifNoneMatch = parseTags(request.headers.get('if-none-match') ?? '')
  if (request.headers.has('if-none-match') && ifNoneMatch !== null) {
    if (ifNoneMatch === '*') return { type: 'absent' }
    if (current !== null && ifNoneMatch.some((t) => t.value === current.etag)) throw new DavError(412)
  }
  if (!request.headers.has('if-match') || ifMatch === null) return { type: 'none' }
  if (ifMatch === '*') return { type: 'exists' }
  const hit = current === null ? undefined : ifMatch.find((t) => !t.weak && t.value === current.etag)
  if (hit === undefined) throw new DavError(412)
  return { type: 'etag', etag: hit.value }
}

/**
 * The seconds a `Timeout` header (RFC 4918 §10.7) grants: the first usable value, capped; `Infinite` is the cap. Nothing
 * usable is the cap too, the server's default.
 */
export function lockTimeout(header: string | null, cap: number): number {
  for (const item of (header ?? '').split(',')) {
    const v = item.trim()
    if (v.toLowerCase() === 'infinite') return cap
    if (v.slice(0, 7).toLowerCase() !== 'second-') continue
    const digits = v.slice(7)
    if (digits !== '' && [...digits].every((c) => c >= '0' && c <= '9')) return Math.min(Number(digits), cap)
  }
  return cap
}

/** `Lock-Token` (RFC 4918 §10.5): `<urn:uuid:...>`; Windows sends it without the brackets. */
export function lockTokenOf(header: string | null): string | null {
  if (header === null) return null
  const v = header.trim()
  return v.startsWith('<') && v.endsWith('>') ? v.slice(1, -1) : v
}
