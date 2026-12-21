import type { BlobId } from 'haraka/core'
import type { FileLock, FileNode, FileNodeId, FilesToken, FileQuery, NodeRole } from '#files'

/**
 * The files half of a store driver: rows only. The semantics (uniqueness, cycles, depth, ids, tokens, quota counters,
 * tombstones, locks) live in `FilesEngine` over these, as `GroupwareTables` does for groupware. The memory and SQLite
 * drivers implement `FilesTables`; Postgres, whose storage is async, implements `AsyncFilesTables`, and the same engine
 * runs over both. A driver owns SQL and nothing else.
 */

/** 0 live, 1 purge pending (hidden, already out of the quota, deleted in batches), 2 kept by a legal hold (hidden, quota-free). */
export type NodeState = 0 | 1 | 2

export interface FilesAccountRow {
  /** The last token handed out. */
  readonly token: FilesToken
  /** Change rows below this were trimmed; `changesSince(t)` with `t < trimmedBelow - 1` is expired. */
  readonly trimmedBelow: FilesToken
  /** The root and Trash were created (`FilesService.open`). */
  readonly seeded: boolean
  /** Bytes of live file rows (state 0), Trash included. */
  readonly storage: number
  /** Live rows (state 0), the root and Trash excluded. */
  readonly nodes: number
}

/** A node as stored. */
export interface FileNodeRow extends FileNode {
  /** `foldName(name)`: unique among the live children of one parent. */
  readonly nameKey: string
  readonly state: NodeState
}

export interface FileAclRow {
  readonly node: FileNodeId
  /** A `Grantee`: a PrincipalId or `anyone`. Entries exist on directories only. */
  readonly grantee: string
  /** RFC 4314 letters. */
  readonly rights: string
}

export interface FileSubscriptionRow {
  readonly principal: string
  readonly node: FileNodeId
  readonly subscribed: boolean
}

export type FileLockRow = FileLock & { readonly created: number }

/** One log row per write, in the commit that made it. A move logs a `remove` in the old parent and a `put` in the new one. */
export interface FileChangeRow {
  readonly token: FilesToken
  readonly node: FileNodeId
  /** The directory the node entered (`put`) or left (`remove`); null for `acl`. */
  readonly parent: FileNodeId | null
  readonly name: string
  readonly op: 'put' | 'remove' | 'acl'
  readonly isDir: boolean
  readonly createdToken: FilesToken
}

export interface FilesTables {
  /** Runs `fn` as one unit: if it throws, every write it made is undone. */
  atomic<T>(fn: () => T): T
  account(): FilesAccountRow
  setAccount(row: FilesAccountRow): void

  /** The row with this id in any state. */
  node(id: FileNodeId): FileNodeRow | undefined
  /** The live child whose `nameKey` is given. */
  child(parent: FileNodeId, nameKey: string): FileNodeRow | undefined
  /** Live children after the cursor `after` (`'<nameKey>\u0000<id>'` of the last row seen; '' = from the start), in (nameKey, id) order. */
  children(parent: FileNodeId, after: string, limit: number): FileNodeRow[]
  /** Live children, for `MAX_CHILDREN`. */
  childCount(parent: FileNodeId): number
  /** The live directory holding a role. */
  byRole(role: NodeRole): FileNodeRow | undefined
  /** Root first, the node last, whatever the states; empty when the id is unknown. */
  ancestors(id: FileNodeId): FileNodeRow[]
  /** The node and every row beneath it in any state, parents before children, at most `limit`. */
  subtree(id: FileNodeId, limit: number): FileNodeRow[]
  /** Live files naming `blob`, at most `limit`. */
  byBlob(blob: BlobId, limit: number): FileNodeRow[]
  /**
   * One step of a query: live rows that may match `q`, ascending by id after `after`, at most `limit`; `last` is null once
   * the scope is exhausted. A superset is allowed: the engine checks every row against the filter.
   */
  search(
    q: FileQuery,
    after: FileNodeId | '',
    limit: number,
  ): { readonly rows: FileNodeRow[]; readonly last: FileNodeId | null }
  /** Every row in every state, ascending by id: `verify` and the account's tear-down. */
  scan(after: FileNodeId | '', limit: number): FileNodeRow[]
  /** Rows in `state`, at most `limit`: the purge batches and the sweeper's hold check. */
  byState(state: 1 | 2, limit: number): FileNodeRow[]
  /** Live top nodes of trashed subtrees with `trashed.at < before`, oldest first. */
  trashedBefore(before: number, limit: number): FileNodeRow[]
  /** Inserts or replaces by id. */
  putNode(row: FileNodeRow): void
  /** Deletes the row; its ACL, subscription and lock rows go with it. */
  removeNode(id: FileNodeId): void
  /** Distinct blob ids of rows in every state, ascending after `after`: the GC reference set. */
  blobs(after: BlobId | '', limit: number): BlobId[]

  acl(node: FileNodeId): FileAclRow[]
  /** Entries naming any of `grantees`, across the account's directories. */
  aclFor(grantees: readonly string[]): FileAclRow[]
  /** A null `rights` removes the entry. */
  putAcl(node: FileNodeId, grantee: string, rights: string | null): void

  subscriptions(principal: string): FileSubscriptionRow[]
  putSubscription(row: FileSubscriptionRow): void

  lock(token: string): FileLockRow | undefined
  /** Locks rooted at any of `nodes`, expired or not. */
  locksRootedAt(nodes: readonly FileNodeId[]): FileLockRow[]
  lockCount(): number
  putLock(row: FileLockRow): void
  removeLock(token: string): void
  /** Deletes locks with `expiresAt <= now`; returns how many. */
  removeExpiredLocks(now: number): number

  addChange(row: FileChangeRow): void
  /** Rows with `since < token <= until`, in token order, at most `limit`; a scope of a directory gives rows whose `parent` it is (and its own `acl` rows). */
  changes(
    scope: { readonly dir: FileNodeId } | { readonly account: true },
    since: FilesToken,
    until: FilesToken,
    limit: number,
  ): FileChangeRow[]
  trimChanges(before: FilesToken): number
}

/** `FilesTables` with async storage (Postgres). The transaction the runner opens replaces `atomic`. */
export type AsyncFilesTables = {
  readonly [K in Exclude<keyof FilesTables, 'atomic'>]: (
    ...args: Parameters<FilesTables[K]>
  ) => Promise<ReturnType<FilesTables[K]>>
}
