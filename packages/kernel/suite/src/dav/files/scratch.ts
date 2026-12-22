import type { BlobId, Rights } from 'haraka/core'
import { hasRights, unionRights } from 'haraka/core'
import { type FileNodeId, foldName, validateName, validatePath, type VisibleNode } from '#files'
import { DavError } from '../http.ts'
import { H } from './errors.ts'
import type { LockView } from './lock-xml.ts'
import { filePrivileges } from './privileges.ts'
import type { PropSubject } from './props.ts'
import type { FilesRequest, Space, Target } from './resolve.ts'
import type { ScratchEntry, ScratchScope } from './scratch-area.ts'
import { nodeSubject } from './subject.ts'
import { needPrivileges } from '../resource.ts'
import type { DavPrivilege } from '../privileges.ts'

/** A request below a real folder that names a scratch entry, existing or not. */
export type ScratchTarget = Extract<Target, { type: 'scratch' }>

/** An entry belongs to the one actor that wrote it, in the folder where it wrote it. */
export const scratchScope = (req: FilesRequest, space: Space, parent: FileNodeId): ScratchScope => ({
  account: req.principal.account,
  actor: req.principal.id,
  space: space.account,
  parent,
})

/**
 * What the actor may do with its scratch entries in a folder: see them with `l`, and change them with `i`. Read, write and
 * unbind are the privileges those two rights show, so every refusal reads like a real file's.
 */
export const scratchRights = (parent: Rights): Rights =>
  unionRights(parent, hasRights(parent, 'l') ? 'r' : '', hasRights(parent, 'i') ? 'wx' : '')

/** The scratch entries of a folder are invisible without `l`. */
export const canSee = (target: ScratchTarget): boolean => hasRights(target.parent.myRights, 'l')

/** 404 unless the target is a visible entry. */
export function visibleEntry(target: ScratchTarget): ScratchEntry {
  if (!canSee(target) || target.entry === null) throw new DavError(404)
  return target.entry
}

export function allow(target: ScratchTarget, privilege: DavPrivilege): void {
  if (!filePrivileges(scratchRights(target.parent.myRights)).has(privilege))
    throw needPrivileges(target.href, privilege)
}

/** A name or depth the store would refuse is refused the same way; a missing scratch parent is a 409. */
export function checkPath(path: readonly string[]): void {
  for (const name of path) if (validateName(name) !== null) throw new DavError(403, H('invalid-name'))
  if (validatePath(path) !== null) throw new DavError(403, H('path-too-long'))
}

const scratchId = (entry: ScratchEntry): FileNodeId => `scratch:${entry.path.map(foldName).join('/')}` as FileNodeId

/** An entry as the property code reads a node. */
export function scratchNode(entry: ScratchEntry, parent: VisibleNode): VisibleNode {
  return {
    id: scratchId(entry),
    parent: parent.id,
    name: entry.path.at(-1) as string,
    type: entry.directory ? 'directory' : 'file',
    role: null,
    blob: entry.directory ? null : (entry.etag as BlobId),
    size: entry.bytes.length,
    mediaType: entry.mediaType,
    executable: false,
    created: entry.created,
    modified: entry.modified,
    accessed: entry.modified,
    changed: entry.modified,
    modseq: 0n,
    createdToken: 0n,
    syncToken: 0n,
    trashed: null,
    myRights: scratchRights(parent.myRights),
    redacted: false,
    isSubscribed: true,
  }
}

/** The entry's lock as the protocol shows it; only its creator can see an entry, so it is always `mine`. */
export function scratchLocks(req: FilesRequest, entry: ScratchEntry, href: string): LockView[] {
  const lock = entry.lock
  if (lock === null) return []
  return [
    {
      lock: {
        token: lock.token,
        node: scratchId(entry),
        principal: lock.principal,
        owner: lock.owner,
        infinite: lock.infinite,
        expiresAt: lock.expiresAt,
      },
      root: href,
      seconds: Math.max(0, Math.round((lock.expiresAt - req.now) / 1000)),
      mine: true,
      ownerName: null,
    },
  ]
}

export function scratchSubject(req: FilesRequest, parent: VisibleNode, entry: ScratchEntry, href: string): PropSubject {
  const subject = nodeSubject(scratchNode(entry, parent), href, scratchLocks(req, entry, href))
  return { ...subject, scratch: true }
}
