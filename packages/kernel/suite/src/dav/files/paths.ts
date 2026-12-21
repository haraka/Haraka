import type { AccountId } from 'haraka/core'
import { normalizeName } from '#files'
import { DavError } from '../http.ts'

/**
 * The URL layout of the files mount:
 *
 *   /dav/files/                       virtual, read-only list of the account roots the user may open
 *   /dav/files/<account>/             an account's root; `<account>` is the store `AccountId`
 *   /dav/files/<account>/<name>/...   folders and files; the user's own root also holds `Shared with me/`
 *
 * Segments are percent-decoded as UTF-8 and NFC-normalised (Finder sends NFD).
 */
export const FILES_PREFIX = '/dav/files'

export type FilesPath =
  | { readonly type: 'root' }
  | { readonly type: 'account'; readonly account: AccountId; readonly segments: readonly string[] }

const enc = encodeURIComponent

/** One path segment, decoded once. Null: invalid UTF-8, empty, a dot segment, or a `/` or NUL inside. */
function decodeSegment(raw: string): string | null {
  let s: string
  try {
    s = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (s === '' || s === '.' || s === '..' || s.includes('/') || s.includes('\0')) return null
  return s
}

/**
 * The resource a pathname names. Null: not under the files mount (404 or 502). A path that is under it but malformed
 * (invalid UTF-8, `//`, `%2F`, `%00`, dot segments) is a 400. A trailing slash is accepted on everything; the caller
 * decides whether a file may have one.
 */
export function parseFilesPath(pathname: string): { readonly path: FilesPath; readonly slash: boolean } | null {
  if (pathname !== FILES_PREFIX && !pathname.startsWith(`${FILES_PREFIX}/`)) return null
  const rest = pathname.slice(FILES_PREFIX.length + 1)
  if (rest === '') return { path: { type: 'root' }, slash: true }
  const raw = rest.split('/')
  const slash = raw.at(-1) === ''
  if (slash) raw.pop()
  const parts: string[] = []
  for (const r of raw) {
    const s = decodeSegment(r)
    if (s === null) throw new DavError(400)
    parts.push(s)
  }
  const [account, ...segments] = parts
  return {
    path: { type: 'account', account: account as AccountId, segments: segments.map(normalizeName) },
    slash,
  }
}

/** RFC 6578 §6.2: a sync token is a URI. The number is the directory's `syncToken`. */
export const FILES_SYNC_PREFIX = 'https://harakamail.com/ns/files/sync/'

export const filesSyncToken = (token: bigint): string => `${FILES_SYNC_PREFIX}${token}`

/** The token of a client's `DAV:sync-token`, or null when it is not one of ours (`DAV:valid-sync-token` fails). */
export function parseFilesSyncToken(uri: string): bigint | null {
  if (!uri.startsWith(FILES_SYNC_PREFIX)) return null
  const n = uri.slice(FILES_SYNC_PREFIX.length)
  if (n === '' || n.length > 19 || ![...n].every((c) => c >= '0' && c <= '9') || (n.length > 1 && n.startsWith('0')))
    return null
  const token = BigInt(n)
  return token < 2n ** 63n ? token : null
}

/** The href of a node: absolute, percent-encoded per segment, a directory ending in `/`. */
export function filesHref(account: AccountId, names: readonly string[], directory: boolean): string {
  const tail = names.map(enc).join('/')
  return `${FILES_PREFIX}/${enc(account)}/${tail}${directory && names.length > 0 ? '/' : ''}`
}

/** A member's href under its directory's. */
export const memberHref = (parent: string, name: string, directory: boolean): string =>
  `${parent}${enc(name)}${directory ? '/' : ''}`

/** The directory form of a request path: the client's own spelling, with the closing `/`. */
export const directoryHref = (pathname: string): string => (pathname.endsWith('/') ? pathname : `${pathname}/`)

/**
 * A `Destination` header or an `If` tag (RFC 4918 §10.3, §10.4) as a path of this mount. The URL is only parsed, never
 * fetched. 400: userinfo, query, fragment, a malformed path. 502: another host, or a path outside the mount
 * (RFC 4918 §9.8.5, §9.9.4).
 */
export function parseDestination(
  value: string,
  requestUrl: URL,
): { readonly path: FilesPath; readonly slash: boolean; readonly pathname: string } {
  let url: URL
  try {
    url = new URL(value, requestUrl)
  } catch {
    throw new DavError(400)
  }
  if (
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    value.includes('?') ||
    value.includes('#')
  )
    throw new DavError(400)
  if (url.host !== requestUrl.host) throw new DavError(502)
  const parsed = parseFilesPath(url.pathname)
  if (parsed === null) throw new DavError(502)
  return { ...parsed, pathname: url.pathname }
}
