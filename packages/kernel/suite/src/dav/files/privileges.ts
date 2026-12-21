import { hasAnyRight, hasRights, KNOWN_RIGHTS, type Rights } from 'haraka/core'
import type { DavPrivilege } from '../privileges.ts'

const D = (p: string) => `{DAV:}${p}` as DavPrivilege

/**
 * The privileges a user's rights give on a node (CORE.md §5.1): `r` reads, `w` writes content and properties, `i` binds,
 * `x` unbinds, `a` reads and writes the ACL. Any known right shows the node's privilege set. A file carries its
 * parent's rights, which is where its `bind` comes from.
 */
export function filePrivileges(rights: Rights): ReadonlySet<DavPrivilege> {
  const out = new Set<DavPrivilege>()
  if (hasAnyRight(rights, KNOWN_RIGHTS)) out.add(D('read-current-user-privilege-set'))
  if (hasRights(rights, 'r')) out.add(D('read'))
  if (hasRights(rights, 'w')) {
    out.add(D('write-properties'))
    out.add(D('write-content'))
  }
  if (hasRights(rights, 'i')) out.add(D('bind'))
  if (hasRights(rights, 'x')) out.add(D('unbind'))
  if (hasRights(rights, 'wix')) out.add(D('write'))
  if (hasRights(rights, 'a')) {
    out.add(D('read-acl'))
    out.add(D('write-acl'))
  }
  return out
}

/** The virtual `/dav/files/` and `Shared with me`: readable and nothing else. */
export const VIRTUAL_PRIVILEGES: ReadonlySet<DavPrivilege> = new Set([D('read'), D('read-current-user-privilege-set')])
