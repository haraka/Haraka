import { type FileNode, ROOT_ID, type VisibleNode } from '#files'
import { toJmapRights } from 'haraka/core'
import { utcDate } from '../mail/headers.ts'
import type { RightsObject } from '../share.ts'
import type { UTCDate } from './types.ts'

export const DEFAULT_MEDIA_TYPE = 'application/octet-stream'

export const COMMON_PROPERTIES = ['@type', 'id', 'parentId', 'name', 'created', 'modified', 'accessed', 'changed']
export const FILE_PROPERTIES = ['blobId', 'size', 'mediaType', 'executable']
export const DIRECTORY_PROPERTIES = ['isSubscribed', 'myRights', 'shareWith', 'role']
export const TRASHED_FROM = 'harakamail.com:trashedFrom'
/** Every property a /get may name; the vendor one only when named. */
export const FILENODE_PROPERTIES = [...COMMON_PROPERTIES, ...FILE_PROPERTIES, ...DIRECTORY_PROPERTIES, TRASHED_FROM]

/** The properties of a node of this type that /get returns without `properties`. */
export const defaultProperties = (node: Pick<FileNode, 'type'>): readonly string[] => [
  ...COMMON_PROPERTIES,
  ...(node.type === 'file' ? FILE_PROPERTIES : DIRECTORY_PROPERTIES),
]

/** A node id as JMAP shows it: the account's top level has no parent. */
export const jmapParent = (parent: string | null): string | null =>
  parent === null || parent === ROOT_ID ? null : parent

/** The store's id of a JMAP `parentId`: null is the root row. */
export const storeParent = (parentId: string | null): string => parentId ?? ROOT_ID

export interface NodeFacts {
  /** Null when the actor may not read the ACL (needs `a`) or the directory has no entries. */
  readonly shareWith: Readonly<Record<string, RightsObject>> | null
}

/**
 * A node as a FileNode object, limited to `wanted` (null: the defaults of its type). A directory the actor can
 * discover but not read (`redacted`) has null content properties (D22 §6). A property defined for the other type is
 * left out, not null (D22 §3.1).
 */
export function nodeObject(
  node: VisibleNode,
  wanted: ReadonlySet<string> | null,
  facts: NodeFacts,
): Record<string, unknown> {
  const isFile = node.type === 'file'
  const has = (p: string) => wanted === null || wanted.has(p)
  const hidden = node.redacted
  const date = (ms: number): UTCDate | null => (hidden ? null : utcDate(ms))
  const out: Record<string, unknown> = { '@type': isFile ? 'File' : 'Directory', id: node.id }
  if (has('parentId')) out.parentId = jmapParent(node.parent)
  if (has('name')) out.name = node.name
  if (has('created')) out.created = date(node.created)
  if (has('modified')) out.modified = date(node.modified)
  if (has('accessed')) out.accessed = date(node.accessed)
  if (has('changed')) out.changed = date(node.changed)
  if (isFile) {
    // a File listed to a user who may not read it (a drop box) shows its name only
    if (has('blobId')) out.blobId = hidden ? null : node.blob
    if (has('size')) out.size = hidden ? null : node.size
    if (has('mediaType')) out.mediaType = hidden ? null : (node.mediaType ?? DEFAULT_MEDIA_TYPE)
    if (has('executable')) out.executable = hidden ? null : node.executable
  } else {
    if (has('isSubscribed')) out.isSubscribed = node.isSubscribed
    if (has('myRights')) out.myRights = toJmapRights('files', node.myRights)
    if (has('shareWith')) out.shareWith = facts.shareWith
    if (has('role')) out.role = hidden ? null : node.role === 'trash' ? 'trash' : null
  }
  if (wanted?.has(TRASHED_FROM))
    out[TRASHED_FROM] =
      hidden || node.trashed === null
        ? null
        : { parentId: jmapParent(node.trashed.parent), name: node.trashed.name, at: utcDate(node.trashed.at) }
  return out
}
