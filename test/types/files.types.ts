// Files: the store contract fits what WebDAV and JMAP need of it, and refuses bad shapes.
import type { AccountId, PrincipalId, ShareKind, TemplateKind } from 'haraka/core'
import {
  type ApplyOptions,
  type BlobRef,
  type FileNodeId,
  FilesError,
  type FilesErrorCode,
  type FileOp,
  type FilesOrigin,
  type FileStore,
  type LockRequest,
  type Precondition,
} from 'haraka-suite/files'
import type { AccountShare, AsyncFilesTables, FilesTables, FilesView } from 'haraka-suite/store'

const origin: FilesOrigin = { protocol: 'webdav', principal: null, session: null }
export const options: ApplyOptions = { onExists: 'replace', origin, atomic: true }

// a view is a drop-in store for the protocol code
export const asStore = (v: FilesView): FileStore => v

// WebDAV COPY Overwrite: T of a tree, and a PUT guarded by If-Match
export const copyTree: FileOp = {
  op: 'copy',
  id: 'N1' as FileNodeId,
  parent: 'N2' as FileNodeId,
  name: 'copy',
  recursive: true,
}
export const guarded: Precondition = { type: 'etag', etag: 'ab12' }

// JMAP: a blob uploaded to another account's shard
export const blob: BlobRef = { id: 'ab12' as BlobRef['id'], size: 3, from: 'a2' as AccountId }

// @ts-expect-error a copy says whether it is recursive
export const copyWithoutRecursive: FileOp = {
  op: 'copy',
  id: 'N1' as FileNodeId,
  parent: 'N2' as FileNodeId,
  name: 'x',
}

// @ts-expect-error there is no such operation
export const unknownOp: FileOp = { op: 'chmod', id: 'N1' as FileNodeId }

// @ts-expect-error a batch says whether it is atomic
export const noAtomic: ApplyOptions = { onExists: 'fail', origin }

export const sharedLock: LockRequest = {
  principal: 'p1' as PrincipalId,
  infinite: false,
  // @ts-expect-error only exclusive write locks exist
  shared: true,
  timeoutSeconds: null,
}

// @ts-expect-error an unknown precondition
export const badPrecondition: Precondition = { type: 'weak' }

export const code: FilesErrorCode = new FilesError('FILES_LOCKED', 'locked').code
// @ts-expect-error a code that does not exist
export const typo: FilesErrorCode = 'FILES_NOT_FOUND'

// files are shared by directory: they are a kind, but not an account-wide template
export const kind: ShareKind = 'files'
// @ts-expect-error files are not an account template
export const templateKind: TemplateKind = 'files'
export const delegate: AccountShare = {
  grantee: 'anyone',
  // @ts-expect-error files are not an account template
  rights: { files: 'lr' },
  send: null,
}

// the async tables drop `atomic` and return promises
export const asyncTables = (t: AsyncFilesTables): Promise<bigint> => t.account().then((a) => a.token)
export const syncTables = (t: FilesTables): bigint => t.account().token
