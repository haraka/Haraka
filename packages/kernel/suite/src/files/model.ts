import { type BlobId, type Brand, HarakaError, type PrincipalId, type Rights, type SessionId } from 'haraka/core'

/** Opaque, random, never reused, unique across the server. The root row is `ROOT_ID`. */
export type FileNodeId = Brand<string, 'FileNodeId'>

/**
 * The account's change counter. JMAP state is `f<token>`; WebDAV sync tokens and directory validators derive from it.
 * 63-bit, so never a JS number.
 */
export type FilesToken = bigint

export type NodeType = 'file' | 'directory'

export type NodeRole = 'root' | 'trash'

/** Half-open `[start, end)`, as `BlobStore.get`. */
export interface ByteRange {
  readonly start: number
  readonly end: number
}

export interface FileNode {
  readonly id: FileNodeId
  /** Null only for the root row; JMAP shows a top-level node's parent as null. */
  readonly parent: FileNodeId | null
  /** NFC, case kept. */
  readonly name: string
  readonly type: NodeType
  readonly role: NodeRole | null
  /** Files only; zero-byte files name the empty blob. */
  readonly blob: BlobId | null
  /** Bytes; 0 for directories. */
  readonly size: number
  readonly mediaType: string | null
  readonly executable: boolean
  /** ms since the epoch, UTC. */
  readonly created: number
  /** Content time. Client-settable; rename and move leave it alone. */
  readonly modified: number
  readonly accessed: number
  /** Server time of the last change to a property both protocols share. */
  readonly changed: number
  /** Token of the last change to this row. */
  readonly modseq: FilesToken
  /** Token that created it: a change row after `since` with `createdToken > since` is a creation. */
  readonly createdToken: FilesToken
  /** Directories: token of the last change among immediate children. WebDAV directory validator. */
  readonly syncToken: FilesToken
  /** Set on the top node of a trashed subtree: when it was trashed and where it came from. */
  readonly trashed: { readonly at: number; readonly parent: FileNodeId; readonly name: string } | null
}

/** A node as a `FilesView` shows it to an actor. */
export interface VisibleNode extends FileNode {
  /** The actor's rights on a directory, or on the parent of a file. */
  readonly myRights: Rights
  /** True when the actor lacks `r`: the node is only an ancestor of something shared with it, and JMAP nulls its content properties (draft §6). */
  readonly redacted: boolean
  /** The actor's own subscription to a directory; always true for the owner. */
  readonly isSubscribed: boolean
}

export interface Page<T> {
  readonly items: readonly T[]
  /** Opaque keyset cursor; null at the end. */
  readonly next: string | null
}

/**
 * One code per wire outcome. `FILES_*` maps to a WebDAV status and a JMAP SetError in the adapters; the table is in the
 * files reference.
 */
export type FilesErrorCode =
  /** Unknown, or not known to the actor: both answer alike. WebDAV 404; JMAP `notFound`, `invalidProperties` for an unknown `parentId`. */
  | 'FILES_NO_NODE'
  /** Known, right missing. 403; `forbidden`. */
  | 'FILES_NO_PERMISSION'
  /** Sibling name taken; `existingId` set. 412 under `Overwrite: F`, 405 for MKCOL; `alreadyExists`. */
  | 'FILES_EXISTS'
  /** The parent is a file. 409; `invalidProperties`. */
  | 'FILES_NOT_DIRECTORY'
  /** A content write to a directory. 405; `invalidProperties`. */
  | 'FILES_IS_DIRECTORY'
  /** Destroy of a non-empty directory without `recursive`. `nodeHasChildren`. */
  | 'FILES_HAS_CHILDREN'
  /** Move or copy into itself or a descendant. 403; `invalidProperties`. */
  | 'FILES_CYCLE'
  /** A role directory renamed, moved or destroyed, or a role already taken. 403; `forbidden` or `alreadyExists`. */
  | 'FILES_ROLE'
  /** A name or path rule (`names.ts`) failed; `reason` says which. 403; `invalidProperties`. */
  | 'FILES_NAME_INVALID'
  | 'FILES_TOO_DEEP'
  /** `reason` says which limit: `nodes` (files.ini max_nodes: JMAP `overQuota`), `children`, `subtree`, `locks`, `query`, `name`. 507; `limit`. */
  | 'FILES_TOO_MANY'
  /** Over `max_file_size`. 413; `tooLarge`. */
  | 'FILES_TOO_BIG'
  /** 507 with `DAV:quota-not-exceeded` (RFC 4331 §6); `overQuota`. */
  | 'FILES_OVER_QUOTA'
  /** `If-Match`, `If-None-Match` or the batch's `ifToken` failed. 412; `stateMismatch`. */
  | 'FILES_PRECONDITION'
  /** A lock covers the target and its token was not presented; `lock` and `blocked` say which. 423; `forbidden`. */
  | 'FILES_LOCKED'
  /** Unknown or expired lock token, or one the caller may not use. */
  | 'FILES_NO_LOCK'
  /** A blob id that is not stored. 500; `blobNotFound`. */
  | 'FILES_BLOB_MISSING'
  /** The announced sha-256 differs from the received bytes. 400. */
  | 'FILES_DIGEST'
  /** A sync token below the trimmed range. 403 `DAV:valid-sync-token`; `cannotCalculateChanges`. */
  | 'FILES_EXPIRED'
  /** The request asks for something this store does not do. */
  | 'FILES_UNSUPPORTED'
  /** A write lost its compare-and-swap to other writes too often. 503 with a short `Retry-After`. */
  | 'FILES_BUSY'
  /** Checksum or invariant failure found on read. */
  | 'FILES_CORRUPT'
  /** Temporary: the store process is away. 503. */
  | 'FILES_UNAVAILABLE'

export interface FilesErrorOptions {
  readonly cause?: unknown
  readonly temporary?: boolean
  readonly existingId?: FileNodeId
  readonly blocked?: FileNodeId
  readonly lock?: FileLock
  readonly reason?: string
}

export class FilesError extends HarakaError<FilesErrorCode> {
  /** FILES_EXISTS: the node holding the name (or the role). */
  readonly existingId: FileNodeId | null
  /** FILES_LOCKED, and the permission or role errors of a recursive request: the node the request could not touch. WebDAV lists it in a 207. */
  readonly blocked: FileNodeId | null
  /** FILES_LOCKED: the lock in the way; its `node` is the lock root (`DAV:lock-token-submitted`). */
  readonly lock: FileLock | null
  /** FILES_NAME_INVALID and FILES_TOO_DEEP: the `NameProblem` or `PathProblem`; FILES_TOO_MANY: the limit. */
  readonly reason: string | null

  constructor(code: FilesErrorCode, message: string, options: FilesErrorOptions = {}) {
    super(code, message, options)
    this.existingId = options.existingId ?? null
    this.blocked = options.blocked ?? null
    this.lock = options.lock ?? null
    this.reason = options.reason ?? null
  }
}

/** Who made the change; copied into beacons and the legal hold's record. */
export interface FilesOrigin {
  readonly protocol: 'webdav' | 'jmap' | 'webmail' | 'mcp' | 'system'
  readonly principal: PrincipalId | null
  readonly session: SessionId | null
}

/** A WebDAV class 2 lock (RFC 4918 §6): exclusive and write only. */
export interface FileLock {
  /** `urn:uuid:<uuid v4>`. */
  readonly token: string
  /** The lock root. */
  readonly node: FileNodeId
  /** The creator: only it may use the token (RFC 4918 §6.4). */
  readonly principal: PrincipalId
  /** `DAV:owner` XML as sent, at most `LOCK_OWNER_BYTES`. */
  readonly owner: string | null
  /** Depth: false 0, true infinity. A lock on a file is never infinite. */
  readonly infinite: boolean
  /** ms. An expired lock counts as absent. */
  readonly expiresAt: number
}
