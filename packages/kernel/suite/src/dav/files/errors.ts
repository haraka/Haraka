import { FilesError, type FileNodeId } from '#files'
import { clark, type XmlElement, x } from '../xml.ts'
import { D, DavError } from '../http.ts'
import { needPrivileges } from '../resource.ts'
import type { DavPrivilege } from '../privileges.ts'

/** The namespace of the error elements this mount invents (`h:invalid-name`, ...). */
export const FILES_NS = 'https://harakamail.com/ns/files'
export const H = (local: string): string => clark(FILES_NS, local)

/** What the failed request knew, for the codes whose wire form depends on the method. */
export interface ErrorContext {
  /** The resource and privilege FILES_NO_PERMISSION is about. */
  readonly denied: { readonly href: string; readonly privilege: DavPrivilege }
  /** FILES_EXISTS: 405 (MKCOL) or 412 (`Overwrite: F`, `If-None-Match: *`). */
  readonly exists: 405 | 412
  /** The href of a node in this request's tree: lock roots and blockers. */
  readonly hrefOf: (id: FileNodeId) => Promise<string>
}

const quota = () => new DavError(507, D('quota-not-exceeded'))

/**
 * A `FilesError` as its DAV status and condition (WEBDAV.md §4.0 rule 4). Anything else is rethrown. FILES_LOCKED names
 * the lock root in `DAV:lock-token-submitted` (RFC 4918 §9.8.5).
 */
export async function fromFilesError(err: unknown, ctx: ErrorContext): Promise<DavError> {
  if (!(err instanceof FilesError)) throw err
  switch (err.code) {
    case 'FILES_NO_NODE':
      return new DavError(404)
    case 'FILES_NO_PERMISSION':
      return needPrivileges(ctx.denied.href, ctx.denied.privilege)
    case 'FILES_EXISTS':
      return new DavError(ctx.exists)
    case 'FILES_NOT_DIRECTORY':
      return new DavError(409)
    case 'FILES_IS_DIRECTORY':
      return new DavError(405)
    case 'FILES_HAS_CHILDREN':
    case 'FILES_CYCLE':
    case 'FILES_ROLE':
      return new DavError(403)
    case 'FILES_NAME_INVALID':
      return new DavError(403, H('invalid-name'))
    case 'FILES_TOO_DEEP':
      return new DavError(403, H('path-too-long'))
    case 'FILES_TOO_MANY':
      if (err.reason === 'locks') return new DavError(403, H('too-many-locks'))
      if (err.reason === 'subtree') return new DavError(403, H('too-many-nodes'))
      return new DavError(507)
    case 'FILES_TOO_BIG':
      return new DavError(413)
    case 'FILES_OVER_QUOTA':
      return quota()
    case 'FILES_PRECONDITION':
      return new DavError(412)
    case 'FILES_LOCKED': {
      const root = err.lock?.node ?? err.blocked
      const href = root === null ? null : await ctx.hrefOf(root).catch(() => null)
      const condition: XmlElement = x(D('lock-token-submitted'), {}, href && x(D('href'), {}, href))
      return new DavError(423, condition)
    }
    case 'FILES_NO_LOCK':
      return new DavError(412, D('lock-token-matches-request-uri'))
    case 'FILES_DIGEST':
      return new DavError(400)
    case 'FILES_EXPIRED':
      return new DavError(403, D('valid-sync-token'))
    case 'FILES_UNSUPPORTED':
      return new DavError(501)
    case 'FILES_BUSY':
      return new DavError(503, null, { 'retry-after': '1' })
    case 'FILES_UNAVAILABLE':
      return new DavError(503, null, { 'retry-after': '30' })
    case 'FILES_BLOB_MISSING':
    case 'FILES_CORRUPT':
      return new DavError(500)
  }
}
