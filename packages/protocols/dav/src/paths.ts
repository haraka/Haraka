import type { AccountId } from 'haraka/core'
import type { CollectionKind } from 'haraka-suite/groupware'

/**
 * The URL layout under `/dav/`:
 *
 *   /dav/principals/<account>/                      principal (RFC 3744 §2, RFC 5397 current-user-principal)
 *   /dav/principals/<account>/calendar-proxy-read/  delegates' group principals (Apple caldav-proxy); and
 *   /dav/principals/<account>/calendar-proxy-write/ -write
 *   /dav/calendars/<account>/                       CALDAV:calendar-home-set
 *   /dav/calendars/<account>/<collection>/          calendar; `inbox` and `outbox` are the RFC 6638 boxes
 *   /dav/calendars/<account>/<collection>/<name>    calendar object resource
 *   /dav/addressbooks/<account>/                    CARDDAV:addressbook-home-set
 *   /dav/addressbooks/<account>/<collection>/       address book
 *   /dav/addressbooks/<account>/<collection>/<name> address object resource
 *
 * `<account>` is the store `AccountId` (stable across address and login changes). Segments are percent-decoded.
 */
export const DAV_PREFIX = '/dav'

/** RFC 6764 §5 bootstrap paths; both redirect to `/dav/`. */
export const WELL_KNOWN_PATHS = ['/.well-known/caldav', '/.well-known/carddav'] as const

/** Calendar-home names reserved for the RFC 6638 scheduling inbox and outbox; MKCALENDAR may not take them. */
export const SCHEDULE_INBOX = 'inbox'
export const SCHEDULE_OUTBOX = 'outbox'

const HOMES: Readonly<Record<string, CollectionKind>> = { calendars: 'calendar', addressbooks: 'addressbook' }
const HOME_SEGMENT: Readonly<Record<CollectionKind, string>> = { calendar: 'calendars', addressbook: 'addressbooks' }

/** The two calendar-proxy groups of a principal. */
export type ProxyAccess = 'read' | 'write'

export type DavPath =
  | { readonly type: 'root' }
  | { readonly type: 'principals' }
  | { readonly type: 'principal'; readonly account: AccountId }
  | { readonly type: 'proxy'; readonly account: AccountId; readonly access: ProxyAccess }
  | { readonly type: 'home'; readonly kind: CollectionKind; readonly account: AccountId }
  | { readonly type: 'collection'; readonly kind: CollectionKind; readonly account: AccountId; readonly name: string }
  | {
      readonly type: 'object'
      readonly kind: CollectionKind
      readonly account: AccountId
      readonly collection: string
      readonly name: string
    }

function decode(segment: string): string | null {
  let s: string
  try {
    s = decodeURIComponent(segment)
  } catch {
    return null
  }
  return s === '' || s === '.' || s === '..' || s.includes('/') ? null : s
}

/**
 * The resource a request path names, or null (404). A trailing slash is optional on everything but objects, which
 * must not have one: clients often omit it on collections (RFC 4918 §5.2).
 */
export function parseDavPath(pathname: string): DavPath | null {
  if (pathname !== DAV_PREFIX && !pathname.startsWith(`${DAV_PREFIX}/`)) return null
  const rest = pathname.slice(DAV_PREFIX.length + 1)
  const raw = rest === '' ? [] : rest.split('/')
  const slash = raw.at(-1) === ''
  if (slash) raw.pop()
  const parts: string[] = []
  for (const r of raw) {
    const s = decode(r)
    if (s === null) return null
    parts.push(s)
  }
  const [top, account, collection, name] = parts
  if (top === undefined) return { type: 'root' }
  if (top === 'principals') {
    if (account === undefined) return { type: 'principals' }
    if (parts.length === 3 && (collection === 'calendar-proxy-read' || collection === 'calendar-proxy-write'))
      return {
        type: 'proxy',
        account: account as AccountId,
        access: collection === 'calendar-proxy-read' ? 'read' : 'write',
      }
    return parts.length === 2 ? { type: 'principal', account: account as AccountId } : null
  }
  const kind = HOMES[top]
  if (kind === undefined || account === undefined) return null
  const a = account as AccountId
  if (collection === undefined) return { type: 'home', kind, account: a }
  if (name === undefined) return { type: 'collection', kind, account: a, name: collection }
  return parts.length === 4 && !slash ? { type: 'object', kind, account: a, collection, name } : null
}

const enc = encodeURIComponent

/** The href of a resource: absolute path, percent-encoded, collections ending in `/`. */
export function davHref(path: DavPath): string {
  switch (path.type) {
    case 'root':
      return `${DAV_PREFIX}/`
    case 'principals':
      return `${DAV_PREFIX}/principals/`
    case 'principal':
      return `${DAV_PREFIX}/principals/${enc(path.account)}/`
    case 'proxy':
      return `${DAV_PREFIX}/principals/${enc(path.account)}/calendar-proxy-${path.access}/`
    case 'home':
      return `${DAV_PREFIX}/${HOME_SEGMENT[path.kind]}/${enc(path.account)}/`
    case 'collection':
      return `${DAV_PREFIX}/${HOME_SEGMENT[path.kind]}/${enc(path.account)}/${enc(path.name)}/`
    case 'object':
      return `${DAV_PREFIX}/${HOME_SEGMENT[path.kind]}/${enc(path.account)}/${enc(path.collection)}/${enc(path.name)}`
  }
}

/** RFC 6578 §6.2: a sync token is a URI. The number is the account's groupware `SyncToken`. */
export const SYNC_TOKEN_PREFIX = 'https://harakamail.com/ns/sync/'

export const syncTokenUri = (token: bigint): string => `${SYNC_TOKEN_PREFIX}${token}`

/** The token of a client's DAV:sync-token, or null when it is not one of ours (DAV:valid-sync-token fails). */
export function parseSyncToken(uri: string): bigint | null {
  if (!uri.startsWith(SYNC_TOKEN_PREFIX)) return null
  const n = uri.slice(SYNC_TOKEN_PREFIX.length)
  if (!/^(0|[1-9]\d{0,18})$/.test(n)) return null
  const token = BigInt(n)
  return token < 2n ** 63n ? token : null
}
