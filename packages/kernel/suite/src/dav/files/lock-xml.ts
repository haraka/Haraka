import { type FileLock, LOCK_OWNER_BYTES } from '#files'
import { child, parseXml, serializeXml, type XmlElement, XmlError, x } from '../xml.ts'
import { D, DavError } from '../http.ts'

/** A LOCK body larger than this is refused (413): `lockinfo` is a few hundred bytes. */
export const MAX_LOCK_BODY = 8 * 1024

/** What a LOCK request asks for. `owner` is the `DAV:owner` element as sent, serialised, for the store to keep. */
export interface LockInfo {
  readonly owner: string | null
}

/**
 * RFC 4918 §14.11 `lockinfo`. Exclusive write locks only: another scope or type is 501 (WEBDAV.md §6.1). An owner that
 * is not well-formed XML within `LOCK_OWNER_BYTES` is 400.
 */
export function parseLockInfo(body: XmlElement): LockInfo {
  if (body.name !== D('lockinfo')) throw new DavError(400)
  const scope = child(body, D('lockscope'))
  const type = child(body, D('locktype'))
  if (!scope || !type) throw new DavError(400)
  if (!child(scope, D('exclusive')) || !child(type, D('write'))) throw new DavError(501)
  const owner = child(body, D('owner'))
  if (owner === undefined) return { owner: null }
  const text = serializeXml(owner, false)
  if (Buffer.byteLength(text) > LOCK_OWNER_BYTES) throw new DavError(400)
  return { owner: text }
}

/** The stored owner element again, or null when it does not parse. */
function ownerElement(stored: string | null): XmlElement | null {
  if (stored === null) return null
  try {
    return parseXml(stored)
  } catch (err) {
    if (err instanceof XmlError) return null
    throw err
  }
}

export interface LockView {
  readonly lock: FileLock
  /** The lock root's href. */
  readonly root: string
  /** Seconds left. */
  readonly seconds: number
  /** The caller created it: only the creator sees the token. */
  readonly mine: boolean
  /** For a lock of another principal: its display name. */
  readonly ownerName: string | null
}

/** `DAV:activelock` (RFC 4918 §14.1). Another principal's lock shows no token: the token is not for them. */
export function activeLock(v: LockView): XmlElement {
  const owner = v.mine ? ownerElement(v.lock.owner) : null
  return x(
    D('activelock'),
    {},
    x(D('locktype'), {}, x(D('write'))),
    x(D('lockscope'), {}, x(D('exclusive'))),
    x(D('depth'), {}, v.lock.infinite ? 'infinity' : '0'),
    owner ?? (v.ownerName === null ? null : x(D('owner'), {}, v.ownerName)),
    x(D('timeout'), {}, `Second-${v.seconds}`),
    v.mine && x(D('locktoken'), {}, x(D('href'), {}, v.lock.token)),
    x(D('lockroot'), {}, x(D('href'), {}, v.root)),
  )
}

/** The `DAV:prop` body LOCK answers with (RFC 4918 §9.10.1). */
export const lockBody = (locks: readonly LockView[]): XmlElement =>
  x(D('prop'), {}, x(D('lockdiscovery'), {}, locks.map(activeLock)))
