import type { AccountId, BlobId, Cancellable, PrincipalId } from 'haraka/core'
import { createServiceRef } from 'haraka/core'
import type { BlobWriter } from 'haraka/core/blob'
import type {
  ByteRange,
  FileLock,
  FileNode,
  FileNodeId,
  FilesError,
  FilesOrigin,
  FilesToken,
  NodeRole,
  Page,
} from './model.ts'
import type { FileQuery } from './query.ts'

/*
 * The contract every protocol adapter (WebDAV, JMAP, webmail state, MCP) uses and none re-implements. The adapters
 * parse, authenticate, call a `FilesView` and map `FilesError`; names, ids, validators, rights, locks, quota, trash and
 * recursion belong to the store. Rules on the signatures:
 *
 * - An async read takes `signal?: Cancellable` last. A method that takes an options bag takes it as `opts.signal`.
 * - Every write is one commit with one token and is answered after the commit.
 * - Unknown means absent: a view answers an id the actor may not know exactly like a missing one.
 */

/** A condition on one node's state, checked inside the commit. */
export type Precondition =
  | { readonly type: 'none' }
  /** `If-None-Match: *`: the name must be free. */
  | { readonly type: 'absent' }
  /** `If-Match: *`: the node must exist. */
  | { readonly type: 'exists' }
  /** `If-Match: "x"`: the blob id of a file, `D<modseq>` of a directory (`fileEtag`). */
  | { readonly type: 'etag'; readonly etag: string }

/** A blob already committed in a blob store. */
export interface BlobRef {
  readonly id: BlobId
  readonly size: number
  /** Set when the bytes are in another account's shard (a copy between accounts): the service streams them over once. */
  readonly from?: AccountId
}

/** Client-settable times, ms. A missing one is "now" on create and unchanged on update. */
export interface Times {
  readonly created?: number
  readonly modified?: number
  readonly accessed?: number
}

/** A directory an earlier op of the same batch creates: `after` is that op's index (JMAP `#creationId` parents). */
export interface CreatedParent {
  readonly after: number
}

export type FileOp =
  | { readonly op: 'mkdir'; readonly parent: FileNodeId | CreatedParent; readonly name: string; readonly times?: Times }
  | {
      readonly op: 'create'
      readonly parent: FileNodeId | CreatedParent
      readonly name: string
      readonly blob: BlobRef
      readonly mediaType?: string
      readonly executable?: boolean
      readonly times?: Times
    }
  | {
      readonly op: 'set-content'
      readonly id: FileNodeId
      readonly blob: BlobRef
      readonly mediaType?: string
      readonly times?: Times
      readonly if?: Precondition
    }
  | {
      /** Rename, move, role, flags and times. Rename and move do not touch `modified`. */
      readonly op: 'update'
      readonly id: FileNodeId
      readonly patch: {
        readonly name?: string
        readonly parent?: FileNodeId
        readonly mediaType?: string
        readonly executable?: boolean
        readonly role?: NodeRole | null
        readonly times?: Times
      }
      readonly if?: Precondition
    }
  | {
      /** Same blob, new rows. A directory needs `recursive`. */
      readonly op: 'copy'
      readonly id: FileNodeId
      readonly parent: FileNodeId
      readonly name: string
      readonly recursive: boolean
      /** Applied to the top node of the copy. */
      readonly override?: { readonly mediaType?: string; readonly executable?: boolean; readonly times?: Times }
    }
  | { readonly op: 'trash'; readonly id: FileNodeId }
  | { readonly op: 'restore'; readonly id: FileNodeId }
  | { readonly op: 'destroy'; readonly id: FileNodeId; readonly recursive: boolean; readonly if?: Precondition }

export type CopyOp = Extract<FileOp, { readonly op: 'copy' }>

export type OnExists = 'fail' | 'replace' | 'rename'

export interface ApplyOptions {
  readonly onExists: OnExists
  /** Lock tokens the caller presented (WebDAV `If`); a lock held by the actor with a presented token is honoured. */
  readonly lockTokens?: readonly string[]
  readonly origin: FilesOrigin
  /** True: any failure undoes the whole batch and `apply` throws the first op's `FilesError`. False: each op stands alone (JMAP /set). */
  readonly atomic: boolean
  /** JMAP `ifInState`: the whole batch fails with FILES_PRECONDITION when the account token differs. */
  readonly ifToken?: FilesToken
  /** `onExists: 'replace'` over a directory with members: false (default) fails with FILES_HAS_CHILDREN, true destroys the subtree (WebDAV `Overwrite: T`). */
  readonly removeChildren?: boolean
  readonly signal?: Cancellable
}

export type OpResult =
  | {
      readonly ok: true
      /** Null after destroy. */
      readonly node: FileNode | null
      /** Ids removed because `onExists: 'replace'` replaced them, and descendants of a recursive destroy. */
      readonly destroyed: readonly FileNodeId[]
      /** `restore` only: the original folder is gone, so the node went to the top level. The user must be told. */
      readonly restoredToTopLevel?: boolean
    }
  | { readonly ok: false; readonly error: FilesError }

/** `apply`: one result per op, in order, and the account token before and after the commit (JMAP `oldState`, `newState`). */
export interface ApplyResult {
  readonly results: readonly OpResult[]
  readonly oldToken: FilesToken
  readonly newToken: FilesToken
}

export interface OpenedFile {
  readonly node: FileNode
  /** Clamped to the size. */
  readonly range: ByteRange
  readonly stream: ReadableStream<Uint8Array>
}

export interface PutTarget {
  /** An existing file, or a name to create under `parent` (a case-fold match replaces that file and keeps its stored name). */
  readonly id?: FileNodeId
  readonly parent?: FileNodeId
  readonly name?: string
}

export interface PutOptions {
  readonly mediaType?: string
  /** From Content-Length when known: lets a too-large or over-quota upload fail before any byte is read. */
  readonly size?: number
  readonly if?: Precondition
  readonly lockTokens?: readonly string[]
  readonly origin: FilesOrigin
  readonly modified?: number
  /** Hex sha-256 the client announced (Repr-Digest). It equals the blob id: a mismatch is FILES_DIGEST and nothing is stored. */
  readonly sha256?: string
  readonly signal?: Cancellable
}

export interface PutResult {
  readonly node: FileNode
  readonly created: boolean
}

export interface Resolved<N extends FileNode = FileNode> {
  /** The deepest node found. */
  readonly node: N
  /** Segments left after it; empty when the path resolved fully. */
  readonly rest: readonly string[]
}

export interface WalkOptions {
  /** 'tree': each directory is followed by its children (JMAP `tree` sort); 'name': breadth by name. */
  readonly order: 'tree' | 'name'
  readonly maxDepth?: number
  /** Include trashed subtrees; default false. */
  readonly trashed?: boolean
}

/** This account's own file rows. */
export interface FilesUsage {
  readonly bytes: number
  readonly nodes: number
}

/**
 * The shared pool (CORE.md §4): `used` and `limit` cover mail, calendars, contacts and files, so a client shows one
 * number. `limit` is null without a configured quota. WebDAV `quota-used-bytes` and `quota-available-bytes`, JMAP
 * Quota objects and the webmail's bar read it.
 */
export interface FilesQuota {
  readonly used: number
  readonly limit: number | null
  /** `max(0, limit - used)`; null without a limit. */
  readonly available: number | null
  readonly files: FilesUsage
  /** `files.ini [limits] max_nodes`; null = none. */
  readonly maxNodes: number | null
}

export type FilesChange =
  | {
      readonly op: 'put' | 'remove'
      readonly token: FilesToken
      readonly node: FileNodeId
      /** The directory the node entered (`put`) or left (`remove`). */
      readonly parent: FileNodeId | null
      /** The node's name at that time: WebDAV sync reports names. */
      readonly name: string
      readonly isDir: boolean
      readonly createdToken: FilesToken
    }
  /** `node` is the directory whose ACL changed. */
  | { readonly op: 'acl'; readonly token: FilesToken; readonly node: FileNodeId }

export type FilesChanges =
  | {
      readonly status: 'ok'
      readonly changes: readonly FilesChange[]
      readonly token: FilesToken
      readonly more: boolean
    }
  /** `since` is below the trimmed range: full resync. */
  | { readonly status: 'expired'; readonly oldest: FilesToken; readonly token: FilesToken }

export interface LockRequest {
  readonly principal: PrincipalId
  readonly owner?: string
  readonly infinite: boolean
  /** Seconds the client asked for; the store clamps it to [LOCK_MIN_SECONDS, LOCK_MAX_SECONDS]. */
  readonly timeoutSeconds: number | null
}

/** "The account's files changed up to `token`": subscribers pull details with `changesSince`. Token 0 = beacons were lost. */
export interface FilesBeacon {
  readonly account: AccountId
  readonly token: FilesToken
}

/** One account's files. `FilesService.open` gives the system view; `SharingService.openFiles` a `FilesView` that enforces rights. */
export interface FileStore {
  readonly account: AccountId

  // reads
  root(signal?: Cancellable): Promise<FileNode>
  trashRoot(signal?: Cancellable): Promise<FileNode>
  /** Missing (in a view: unknown) ids are left out. */
  get(ids: readonly FileNodeId[], signal?: Cancellable): Promise<readonly FileNode[]>
  /** The live node whose folded name equals `name`'s, so lookup is case-insensitive. */
  child(parent: FileNodeId, name: string, signal?: Cancellable): Promise<FileNode | null>
  /** Name order (`foldName`, then id). */
  list(
    parent: FileNodeId,
    page: { readonly after?: string; readonly limit: number },
    signal?: Cancellable,
  ): Promise<Page<FileNode>>
  /** Walks `segments` (decoded, NFC-normalised by the caller) from `from` in one transaction. */
  resolve(from: FileNodeId, segments: readonly string[], signal?: Cancellable): Promise<Resolved>
  /** Root first, the node last: JMAP `fetchParents`, WebDAV hrefs, the UI's breadcrumb. */
  ancestors(id: FileNodeId, signal?: Cancellable): Promise<readonly FileNode[]>
  walk(from: FileNodeId, opts: WalkOptions, signal?: Cancellable): AsyncIterable<readonly FileNode[]>
  /** JMAP FileNode/query. At most `QUERY_MAX_ROWS` rows are examined. */
  query(
    q: FileQuery,
    window: { readonly position: number; readonly limit: number | null },
    signal?: Cancellable,
  ): Promise<{ readonly ids: readonly FileNodeId[]; readonly total: number }>
  /** The live files holding `blob`, at most `limit`: JMAP `Blob/lookup`, download of a file's blob, `resolveBlob`. */
  nodesByBlob(blob: BlobId, limit: number, signal?: Cancellable): Promise<readonly FileNode[]>
  usage(signal?: Cancellable): Promise<FilesUsage>
  quota(signal?: Cancellable): Promise<FilesQuota>
  token(signal?: Cancellable): Promise<FilesToken>
  changesSince(
    scope: { readonly dir: FileNodeId } | { readonly account: true },
    since: FilesToken | null,
    limit: number,
    signal?: Cancellable,
  ): Promise<FilesChanges>
  /** Beacons after each commit, at-least-once, may coalesce. Unsubscribes on `signal` or the returned function. */
  watch(listener: (beacon: FilesBeacon) => void, signal?: Cancellable): () => void

  // content
  /** Streams from the blob store. `range` is half-open; `parseRange` in `http.ts` has validated it against the size. */
  read(id: FileNodeId, range?: ByteRange, signal?: Cancellable): Promise<OpenedFile>
  /**
   * Streams `body` into the blob store (enforcing max file size and quota), then replaces or creates the node in one
   * commit that re-checks `if`, locks and names. The old content stays visible until that commit. On any failure the
   * writer is aborted; a blob committed before a failed row commit is unreferenced and GC removes it.
   */
  put(
    target: PutTarget,
    body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
    opts: PutOptions,
  ): Promise<PutResult>
  /** A writer into this account's blob shard, for callers that upload first (`FileOp` `create` and `set-content` take the id). */
  blobWriter(signal?: Cancellable): BlobWriter

  // writes
  apply(ops: readonly FileOp[], opts: ApplyOptions): Promise<ApplyResult>
  mkdir(parent: FileNodeId, name: string, opts: ApplyOptions): Promise<FileNode>
  move(
    id: FileNodeId,
    to: { readonly parent: FileNodeId; readonly name: string },
    opts: ApplyOptions,
  ): Promise<OpResult>
  copy(
    id: FileNodeId,
    to: { readonly parent: FileNodeId; readonly name: string },
    opts: ApplyOptions & { readonly recursive: boolean },
  ): Promise<OpResult>
  /** Moves under Trash with a collision-free name, remembering `trashed`. */
  trash(ids: readonly FileNodeId[], opts: ApplyOptions): Promise<readonly OpResult[]>
  /** Back to the original folder, or the top level when it is gone (`restoredToTopLevel`). */
  restore(ids: readonly FileNodeId[], opts: ApplyOptions): Promise<readonly OpResult[]>
  /** Permanent. A directory needs `recursive` (WebDAV DELETE sends it; JMAP maps `onDestroyRemoveChildren`). */
  destroy(ids: readonly FileNodeId[], recursive: boolean, opts: ApplyOptions): Promise<readonly OpResult[]>

  // locks (WebDAV class 2)
  /** On a missing name: creates an empty file and locks it (RFC 4918 §9.10.4). Needs `w`, or `i` for the new name. */
  lock(
    target: { readonly id: FileNodeId } | { readonly parent: FileNodeId; readonly name: string },
    req: LockRequest,
    opts: ApplyOptions,
  ): Promise<{ readonly lock: FileLock; readonly created: FileNode | null }>
  refreshLock(
    token: string,
    principal: PrincipalId,
    timeoutSeconds: number | null,
    signal?: Cancellable,
  ): Promise<FileLock>
  unlock(token: string, principal: PrincipalId, signal?: Cancellable): Promise<void>
  /** The locks covering `id`: its own and those of infinite-depth ancestors (`lockdiscovery`). Expired ones are left out. */
  locksOn(id: FileNodeId, signal?: Cancellable): Promise<readonly FileLock[]>
  /** The locks rooted exactly at these nodes: `lockdiscovery` of a listing without a call per member. */
  locksRootedAt(ids: readonly FileNodeId[], signal?: Cancellable): Promise<readonly FileLock[]>

  // maintenance
  /** Problems found; empty when the account is consistent (`haraka store verify`). */
  verify(signal?: Cancellable): Promise<readonly string[]>
}

/** Opens accounts. One per process, like `GroupwareService`. */
export interface FilesService {
  /**
   * The system's view of an account, with no rights: retention, verify, admin and the service's own sweep. The first
   * open seeds the root and Trash.
   */
  open(account: AccountId, signal?: Cancellable): Promise<FileStore>
  /** Removes every file row of the account. The blobs are GC's. The caller has checked the legal hold. */
  deleteAccount(account: AccountId, signal?: Cancellable): Promise<void>
  /** Drops change rows below `before` (retention job). */
  trimTombstones(account: AccountId, before: FilesToken, signal?: Cancellable): Promise<number>
  /** Accounts with file rows. */
  accounts(signal?: Cancellable): AsyncIterable<readonly AccountId[]>
  /**
   * Purges rows in state purge-pending in batches of `PURGE_BATCH`, and permanently removes expired Trash entries unless
   * the account is held. Called by the sweep timer.
   */
  sweep(account: AccountId, signal?: Cancellable): Promise<{ readonly purged: number; readonly freedBytes: number }>
  /** Every blob id any row names, in every state: the GC's reference set. Paged. */
  blobs(account: AccountId, signal?: Cancellable): AsyncIterable<readonly BlobId[]>
  close(): Promise<void>
}

export const filesServiceRef = createServiceRef<FilesService>('files.service')
