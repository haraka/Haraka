import type { AccountId, BlobId, Cancellable, PrincipalId } from 'haraka/core'
import type {
  ApplyOptions,
  ApplyResult,
  BlobRef,
  FileLock,
  FileNode,
  FileNodeId,
  FileOp,
  FilesChanges,
  FilesError,
  FilesOrigin,
  FilesToken,
  FilesUsage,
  FileQuery,
  LockRequest,
  Page,
  Precondition,
  PutResult,
  PutTarget,
  Resolved,
} from '#files'
import type { FileAclRow, FileSubscriptionRow } from '../core/files-tables.ts'
import type { FilesStep } from './steps.ts'

/** An ACL write inside an `apply` batch: the view has already checked the grant. */
export interface EngineAclOp {
  readonly op: 'acl'
  readonly id: FileNodeId
  readonly grantee: string
  /** Null removes the entry. */
  readonly rights: string | null
}

export type EngineOp = FileOp | EngineAclOp

export type EngineApplyOptions = Omit<ApplyOptions, 'signal'>

/** `ApplyResult` with what the sharing layer needs: the directories whose ACL ended with their destruction. */
export interface EngineApplyResult extends ApplyResult {
  readonly unshared: readonly FileNodeId[]
}

/** What one write may use. `storage` is the most bytes the account's file rows may hold, null for no quota. */
export interface FilesWriteLimits {
  readonly maxFileSize: number
  /** Files and folders per account, null for no limit. */
  readonly maxNodes: number | null
  readonly storage: number | null
  /** The account is on legal hold: a write that replaces a file's content keeps the old version as a hidden row. */
  readonly held?: boolean
}

export interface FilesEnginePutOptions {
  readonly mediaType?: string
  readonly if?: Precondition
  readonly lockTokens?: readonly string[]
  readonly origin: FilesOrigin
  readonly modified?: number
}

export interface FilesEngineOptions {
  /** Opaque node ids: random by default, so a restored backup's ids never collide with new ones. */
  readonly newId?: () => string
  readonly now?: () => number
  readonly newLockToken?: () => string
}

/** A directory's ancestors with every ACL entry on them: what the view computes a node's rights from. */
export interface AclChain {
  /** Root first, the node last. */
  readonly chain: readonly FileNode[]
  readonly acl: readonly FileAclRow[]
}

/**
 * How engine steps execute: memory at once, store-sqlite inside its group-commit transaction (resolving after COMMIT),
 * Postgres in one SQL transaction (`write` takes the account row lock first). Each call is one atomic unit.
 */
export type FilesRunner = <T>(step: () => FilesStep<T>, mode: 'read' | 'write', signal?: Cancellable) => Promise<T>

/**
 * One account's file rows with the store semantics, as each driver serves them: `FileStore` without blobs, the
 * notifier and the service's limits, which the caller passes per write. `FilesEngine` over the driver's tables is all
 * of it (`engineFilesDriver`); a driver supplies the runner and the tables.
 */
export interface FilesAccountDriver {
  readonly account: AccountId
  root(signal?: Cancellable): Promise<FileNode>
  trashRoot(signal?: Cancellable): Promise<FileNode>
  get(ids: readonly FileNodeId[], signal?: Cancellable): Promise<readonly FileNode[]>
  child(parent: FileNodeId, name: string, signal?: Cancellable): Promise<FileNode | null>
  list(
    parent: FileNodeId,
    page: { readonly after?: string; readonly limit: number },
    signal?: Cancellable,
  ): Promise<Page<FileNode>>
  resolve(from: FileNodeId, segments: readonly string[], signal?: Cancellable): Promise<Resolved>
  ancestors(id: FileNodeId, signal?: Cancellable): Promise<readonly FileNode[]>
  nodesByBlob(blob: BlobId, limit: number, signal?: Cancellable): Promise<readonly FileNode[]>
  query(
    q: FileQuery,
    window: { readonly position: number; readonly limit: number | null },
    signal?: Cancellable,
  ): Promise<{ readonly ids: readonly FileNodeId[]; readonly total: number }>
  usage(signal?: Cancellable): Promise<FilesUsage>
  token(signal?: Cancellable): Promise<FilesToken>
  changesSince(
    scope: { readonly dir: FileNodeId } | { readonly account: true },
    since: FilesToken | null,
    limit: number,
    signal?: Cancellable,
  ): Promise<FilesChanges>
  /**
   * One commit. `forced` fails the ops at those indexes before anything runs (the service refuses ops whose blob is
   * missing). With `opts.atomic` the first failure throws its `FilesError` and nothing is written.
   */
  apply(
    ops: readonly EngineOp[],
    opts: EngineApplyOptions,
    limits: FilesWriteLimits,
    forced: ReadonlyMap<number, FilesError>,
    signal?: Cancellable,
  ): Promise<EngineApplyResult>
  /** The checks of `put` without writing, so a refused upload fails before any byte is read. `size` null: unknown. */
  checkPut(
    target: PutTarget,
    size: number | null,
    opts: FilesEnginePutOptions,
    limits: FilesWriteLimits,
    signal?: Cancellable,
  ): Promise<void>
  /** Replaces or creates the file for the blob the service has just committed. */
  put(
    target: PutTarget,
    blob: BlobRef,
    opts: FilesEnginePutOptions,
    limits: FilesWriteLimits,
    signal?: Cancellable,
  ): Promise<PutResult & { readonly token: FilesToken }>
  /** `empty` is the committed empty blob, used when a name is locked before the file exists. */
  lock(
    target: { readonly id: FileNodeId } | { readonly parent: FileNodeId; readonly name: string },
    req: LockRequest,
    empty: BlobRef,
    opts: EngineApplyOptions,
    limits: FilesWriteLimits,
    signal?: Cancellable,
  ): Promise<{ readonly lock: FileLock; readonly created: FileNode | null; readonly token: FilesToken | null }>
  refreshLock(
    token: string,
    principal: PrincipalId,
    timeoutSeconds: number | null,
    signal?: Cancellable,
  ): Promise<FileLock>
  unlock(token: string, principal: PrincipalId, signal?: Cancellable): Promise<void>
  locksOn(id: FileNodeId, signal?: Cancellable): Promise<readonly FileLock[]>
  locksRootedAt(ids: readonly FileNodeId[], signal?: Cancellable): Promise<readonly FileLock[]>
  trimTombstones(before: FilesToken, signal?: Cancellable): Promise<number>
  /** Problems the rows show: counters, tree, names, roles, tokens, the log. */
  verify(signal?: Cancellable): Promise<readonly string[]>
  blobs(signal?: Cancellable): AsyncIterable<readonly BlobId[]>

  // rows the sharing layer reads and writes
  /** The live directory or file and its ancestors with their ACL entries; null when it is unknown or hidden. */
  aclChain(id: FileNodeId, signal?: Cancellable): Promise<AclChain | null>
  /** Every ACL entry on live directories. */
  aclAll(signal?: Cancellable): Promise<readonly FileAclRow[]>
  /** Entries naming any of `grantees` on live directories. */
  aclFor(grantees: readonly string[], signal?: Cancellable): Promise<readonly FileAclRow[]>
  subscriptions(principal: string, signal?: Cancellable): Promise<readonly FileSubscriptionRow[]>
  /** One commit that moves the account token; the directory then reads as changed. */
  setSubscription(principal: string, dir: FileNodeId, subscribed: boolean, signal?: Cancellable): Promise<FilesToken>

  // sweep
  /** Deletes up to `limit` rows that are purge-pending; `freedBytes` is the bytes their file rows named. */
  purge(limit: number, signal?: Cancellable): Promise<{ readonly purged: number; readonly freedBytes: number }>
  /** Tops of trashed subtrees trashed before `before`, oldest first. */
  expiredTrash(before: number, limit: number, signal?: Cancellable): Promise<readonly FileNodeId[]>
}

/** The files half of a store driver. */
export interface FilesDriver {
  readonly name: string
  /** Opens one account. With `seed`, the first open creates the root and Trash; false opens without seeding (verify). */
  open(account: AccountId, seed: boolean, signal?: Cancellable): Promise<FilesAccountDriver>
  /** Removes the account's file rows. */
  deleteAccount(account: AccountId, signal?: Cancellable): Promise<void>
  /** Accounts with file rows. */
  accounts(signal?: Cancellable): AsyncIterable<readonly AccountId[]>
}
