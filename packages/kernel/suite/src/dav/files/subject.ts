import type { AccountId, PrincipalId } from 'haraka/core'
import type { FileLock, FilesQuota, VisibleNode } from '#files'
import type { FilesView } from '#store'
import { D } from '../http.ts'
import type { DavPrivilege } from '../privileges.ts'
import type { PropRequest } from '../props.ts'
import { type FilesRequest, hrefIn, type Space } from './resolve.ts'
import type { LockView } from './lock-xml.ts'
import { filePrivileges, VIRTUAL_PRIVILEGES } from './privileges.ts'
import type { PropContext, PropSubject } from './props.ts'

export const READ = D('read') as DavPrivilege
export const WRITE_PROPERTIES = D('write-properties') as DavPrivilege
export const WRITE_CONTENT = D('write-content') as DavPrivilege
export const BIND = D('bind') as DavPrivilege
export const UNBIND = D('unbind') as DavPrivilege

/** The quota of an account's shared pool, read once per request. */
export function quotaContext(req: FilesRequest): (view: FilesView) => PropContext {
  const memo = new Map<AccountId, Promise<FilesQuota>>()
  return (view) => ({
    quota: () => {
      let q = memo.get(view.account)
      if (q === undefined) {
        q = view.quota(req.signal)
        memo.set(view.account, q)
      }
      return q
    },
  })
}

/** A lock as the protocol shows it: root href, seconds left, whose it is. */
export async function lockViews(
  req: FilesRequest,
  space: Space,
  locks: readonly FileLock[],
): Promise<readonly LockView[]> {
  const out: LockView[] = []
  for (const lock of locks) {
    const mine = lock.principal === req.principal.id
    out.push({
      lock,
      root: (await hrefIn(space, lock.node, req.signal)) ?? req.url.pathname,
      seconds: Math.max(0, Math.round((lock.expiresAt - req.now) / 1000)),
      mine,
      ownerName: mine ? null : await req.displayName(lock.principal as PrincipalId),
    })
  }
  return out
}

/** A node of a space as a property subject; `name` and `href` override the stored name for a mount root. */
export function nodeSubject(node: VisibleNode, href: string, locks: readonly LockView[], name?: string): PropSubject {
  const privileges = filePrivileges(node.myRights)
  return {
    href,
    kind: node.type === 'directory' ? 'collection' : 'file',
    displayName: name ?? (node.parent === null ? 'Files' : node.name),
    node,
    rights: node.myRights,
    readable: privileges.has(READ),
    privileges,
    locks,
  }
}

/** The virtual `/dav/files/` and `Shared with me`. */
export const virtualSubject = (href: string, displayName: string): PropSubject => ({
  href,
  kind: 'collection',
  displayName,
  node: null,
  rights: '',
  readable: true,
  privileges: VIRTUAL_PRIVILEGES,
  locks: [],
})

/** True when the request names `lockdiscovery`, so a listing must fetch its locks. */
export const wantsLocks = (pr: PropRequest): boolean =>
  pr.type === 'allprop' ||
  pr.type === 'propname' ||
  (pr.type === 'prop' && pr.props.some((p) => p.name === D('lockdiscovery')))
