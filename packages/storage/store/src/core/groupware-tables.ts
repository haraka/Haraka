import type {
  Collection,
  CollectionId,
  CollectionKind,
  Etag,
  GroupwareQuery,
  ObjectId,
  ParsedObject,
  ScheduleTag,
  SyncToken,
} from '@haraka/groupware'

/**
 * The groupware half of a store driver (09 §4): rows only, the semantics (preconditions, UID rule, tokens,
 * tombstones) live in `GroupwareEngine` over them, as `Tables` does for mail. The memory and SQLite drivers implement
 * `GroupwareTables`; Postgres, whose storage is async, implements `AsyncGroupwareTables`, and the same engine runs over
 * both.
 */
export interface GroupwareAccountRow {
  /** The last token handed out. */
  readonly token: SyncToken
  /** Change rows below this were trimmed; `changesSince(t)` with `t < trimmedBelow - 1` is expired. */
  readonly trimmedBelow: SyncToken
  /** Default collections were created once; never again (GroupwareService.open). */
  readonly seeded: boolean
  /** Bytes of every stored object, for the account quota. */
  readonly storage: number
}

/** `Collection` as stored; `syncToken` is the highest modseq of the collection or its objects. */
export type CollectionRow = Collection

export interface ObjectRow {
  readonly id: ObjectId
  readonly collection: CollectionId
  readonly name: string
  /** `index.uid`, as a column for the UID rule and JMAP `uid` filters. */
  readonly uid: string
  readonly etag: Etag
  readonly scheduleTag: ScheduleTag | null
  readonly contentType: string
  readonly data: Uint8Array
  readonly parsed: ParsedObject
  readonly modseq: SyncToken
  readonly createdToken: SyncToken
}

/** `parsed.index.instances` as rows, for time-range and free-busy lookups by interval. */
export interface InstanceRow {
  readonly object: ObjectId
  readonly collection: CollectionId
  readonly start: number
  readonly end: number
}

/** One log row per write, in the commit that made it. Collection rows have `object` null. */
export interface GroupwareChangeRow {
  readonly token: SyncToken
  readonly kind: CollectionKind
  readonly collection: CollectionId
  readonly object: ObjectId | null
  /** The object name; null for collection rows. */
  readonly name: string | null
  readonly createdToken: SyncToken
  readonly removed: boolean
}

export interface GroupwareTables {
  /** Runs `fn` as one unit: if it throws, every write it made is undone. */
  atomic<T>(fn: () => T): T
  account(): GroupwareAccountRow
  setAccount(row: GroupwareAccountRow): void
  collections(kind: CollectionKind): CollectionRow[]
  collection(id: CollectionId): CollectionRow | undefined
  collectionByName(kind: CollectionKind, name: string): CollectionRow | undefined
  putCollection(row: CollectionRow): void
  /** Also removes its objects and instances (the engine logs their tombstones first). */
  removeCollection(id: CollectionId): void
  /** Name order, names after `after`; `names` null = all. */
  objects(collection: CollectionId, names: readonly string[] | null, after: string, limit: number): ObjectRow[]
  objectsById(ids: readonly ObjectId[]): ObjectRow[]
  /** Objects in `collection`, for `GroupwareLimits.maxObjectsPerCollection`. */
  objectCount(collection: CollectionId): number
  /** Objects of `collections` with `modseq > after`, ascending by modseq, at most `limit`: an initial sync's snapshot. */
  objectsByModseq(collections: readonly CollectionId[], after: SyncToken, limit: number): ObjectRow[]
  /** Objects with this UID in the given collections, for the per-collection or per-account UID rule. */
  objectsByUid(collections: readonly CollectionId[], uid: string): ObjectRow[]
  /** Inserts or replaces the row for (`collection`, `name`) and its instance rows. */
  putObject(row: ObjectRow): void
  removeObject(collection: CollectionId, name: string): void
  /**
   * One step of a query: object ids that may match `q`, ascending, after `after`, at most `limit`; `last` is null once
   * the scope is exhausted. `q.collections` is never null here: the engine resolves it. A superset is allowed: the
   * engine checks every row against the index.
   */
  search(
    q: GroupwareQuery,
    after: ObjectId | '',
    limit: number,
  ): { readonly ids: ObjectId[]; readonly last: ObjectId | null }
  addChange(row: GroupwareChangeRow): void
  /** Rows with `since < token <= until`, in token order, at most `limit`; `collection` null = every collection. */
  changes(since: SyncToken, until: SyncToken, collection: CollectionId | null, limit: number): GroupwareChangeRow[]
  trimChanges(before: SyncToken): number
  /**
   * The account's sharing rows (`AccountSharingDriver`: templates, settings, collection ACLs, per-user calendar data,
   * share events) as JSON text by key, in key order; `prefix` '' = all.
   */
  sharingRows(prefix: string): { readonly key: string; readonly value: string }[]
  /** Null removes the row. */
  putSharingRow(key: string, value: string | null): void
}

/** `GroupwareTables` with async storage (Postgres). The transaction the runner opens replaces `atomic`. */
export type AsyncGroupwareTables = {
  readonly [K in Exclude<keyof GroupwareTables, 'atomic'>]: (
    ...args: Parameters<GroupwareTables[K]>
  ) => Promise<ReturnType<GroupwareTables[K]>>
}
