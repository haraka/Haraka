import type { AccountId, Cancellable } from 'haraka/core'
import {
  type Collection,
  type CollectionId,
  type CollectionKind,
  type CollectionPatch,
  type CollectionSpec,
  type GroupwareChanges,
  GroupwareError,
  type GroupwareQuery,
  type ObjectFields,
  type ObjectId,
  type ParsedObject,
  type Precondition,
  type PutResult,
  type QueryHit,
  type StoredObject,
  type SyncToken,
} from '#groupware'
import { StoreError } from '../errors.ts'
import {
  type EngineMoveOptions,
  type EnginePutOptions,
  GroupwareEngine,
  type GroupwareDefaults,
  type GroupwareEngineOptions,
  type Page,
  type SharingRowWrite,
  type WriteLimits,
} from './engine.ts'
import { MemoryGroupwareTables } from './memory-tables.ts'
import { runSync, type Step } from './steps.ts'

/**
 * How engine steps execute: memory at once, store-sqlite inside its group-commit transaction (resolving after COMMIT),
 * Postgres in one SQL transaction (`write` takes the account row lock first). Each call is one atomic unit.
 */
export type GroupwareRunner = <T>(step: () => Step<T>, mode: 'read' | 'write', signal?: Cancellable) => Promise<T>

/**
 * One account's groupware rows with the store semantics, as each driver serves them: `GroupwareStore` without the
 * notifier, the origin and the service's limits, which the caller passes per write.
 */
export interface GroupwareAccountDriver {
  readonly account: AccountId
  collections(kind: CollectionKind, signal?: Cancellable): Promise<readonly Collection[]>
  collection(id: CollectionId, signal?: Cancellable): Promise<Collection>
  collectionByName(kind: CollectionKind, name: string, signal?: Cancellable): Promise<Collection | null>
  createCollection(spec: CollectionSpec, limits: WriteLimits, signal?: Cancellable): Promise<Collection>
  updateCollection(id: CollectionId, patch: CollectionPatch, signal?: Cancellable): Promise<Collection>
  /** `ifToken` as `GroupwareEngine.deleteCollection` takes it. */
  deleteCollection(id: CollectionId, ifToken: SyncToken | null, signal?: Cancellable): Promise<SyncToken>
  put(
    collection: CollectionId,
    name: string,
    bytes: Uint8Array,
    parsed: ParsedObject,
    opts: EnginePutOptions,
    limits: WriteLimits,
    signal?: Cancellable,
  ): Promise<PutResult>
  get(
    collection: CollectionId,
    names: readonly string[] | null,
    fields: ObjectFields,
    signal?: Cancellable,
  ): AsyncIterable<readonly StoredObject[]>
  getById(ids: readonly ObjectId[], fields: ObjectFields, signal?: Cancellable): Promise<readonly StoredObject[]>
  delete(collection: CollectionId, name: string, precondition: Precondition, signal?: Cancellable): Promise<SyncToken>
  move(
    from: CollectionId,
    name: string,
    to: CollectionId,
    toName: string,
    opts: EngineMoveOptions,
    limits: WriteLimits,
    signal?: Cancellable,
  ): Promise<PutResult>
  query(q: GroupwareQuery, fields: ObjectFields, signal?: Cancellable): AsyncIterable<readonly QueryHit[]>
  changesSince(
    scope: { readonly collection: CollectionId } | { readonly kind: CollectionKind },
    since: SyncToken | null,
    limit: number,
    signal?: Cancellable,
  ): Promise<GroupwareChanges>
  token(signal?: Cancellable): Promise<SyncToken>
  /** Drops change rows below `before`; tokens older than that answer `expired`. */
  trimTombstones(before: SyncToken, signal?: Cancellable): Promise<number>
  /** Problems the rows show (tokens, ETags, the UID rule, the quota counter, the log), plus the driver's own checks. */
  verify(signal?: Cancellable): Promise<readonly string[]>
  /** The account's sharing rows by key prefix (`GroupwareEngine.sharingRows`). */
  sharingRows(
    prefix: string,
    signal?: Cancellable,
  ): Promise<readonly { readonly key: string; readonly value: string }[]>
  /** One commit of sharing rows, moving the tokens of what they touch (`GroupwareEngine.putSharing`). */
  putSharing(
    rows: readonly SharingRowWrite[],
    touch: { readonly collections: readonly CollectionId[]; readonly objects: readonly ObjectId[] },
    signal?: Cancellable,
  ): Promise<SyncToken>
}

/** The groupware half of a store driver. */
export interface GroupwareDriver {
  readonly name: string
  /**
   * Opens one account. With `defaults`, the first open creates its rows and default collections; null opens
   * without seeding (verify).
   */
  open(account: AccountId, defaults: GroupwareDefaults | null, signal?: Cancellable): Promise<GroupwareAccountDriver>
  /** Removes the account's groupware data. */
  deleteAccount(account: AccountId, signal?: Cancellable): Promise<void>
  /** Accounts with groupware rows. */
  accounts(signal?: Cancellable): AsyncIterable<readonly AccountId[]>
}

/**
 * A storage failure as the `GroupwareError` the contract promises: a `StoreError` (commit, connection, schema, a store
 * process away) becomes `GW_CORRUPT` or `GW_UNAVAILABLE`, temporary as it was.
 */
export function groupwareError(err: unknown): unknown {
  if (!(err instanceof StoreError)) return err
  return new GroupwareError(err.code === 'STORE_CORRUPT' ? 'GW_CORRUPT' : 'GW_UNAVAILABLE', err.message, {
    cause: err,
    temporary: err.temporary,
  })
}

/** A `GroupwareAccountDriver` over a `GroupwareEngine`: paging, signals and the runner. */
export function engineGroupwareDriver(
  account: AccountId,
  engine: GroupwareEngine,
  run: GroupwareRunner,
  pageSize: number,
): GroupwareAccountDriver {
  const read = async <T>(step: () => Step<T>, signal?: Cancellable) => {
    signal?.throwIfAborted()
    return run(step, 'read', signal)
  }
  const write = async <T>(step: () => Step<T>, signal?: Cancellable) => {
    signal?.throwIfAborted()
    return run(step, 'write', signal)
  }
  async function* pages<T, C>(next: (after: C | '') => () => Step<Page<T, C>>, signal?: Cancellable) {
    let after: C | '' = ''
    for (;;) {
      const page: Page<T, C> = await read(next(after), signal)
      if (page.items.length) yield page.items
      if (page.last === null) return
      after = page.last
    }
  }
  return {
    account,
    collections: (kind, signal) => read(() => engine.collections(kind), signal),
    collection: (id, signal) => read(() => engine.collection(id), signal),
    collectionByName: (kind, name, signal) => read(() => engine.collectionByName(kind, name), signal),
    createCollection: (spec, limits, signal) => write(() => engine.createCollection(spec, limits), signal),
    updateCollection: (id, patch, signal) => write(() => engine.updateCollection(id, patch), signal),
    deleteCollection: (id, ifToken, signal) => write(() => engine.deleteCollection(id, ifToken), signal),
    put: (collection, name, bytes, parsed, opts, limits, signal) =>
      write(() => engine.put(collection, name, bytes, parsed, opts, limits), signal),
    get: (collection, names, fields, signal) =>
      pages<StoredObject, string>((after) => () => engine.getPage(collection, names, fields, after, pageSize), signal),
    getById: (ids, fields, signal) => read(() => engine.getById(ids, fields), signal),
    delete: (collection, name, precondition, signal) =>
      write(() => engine.delete(collection, name, precondition), signal),
    move: (from, name, to, toName, opts, limits, signal) =>
      write(() => engine.move(from, name, to, toName, opts, limits), signal),
    query: (q, fields, signal) =>
      pages<QueryHit, ObjectId>((after) => () => engine.queryPage(q, fields, after, pageSize), signal),
    changesSince: (scope, since, limit, signal) => read(() => engine.changesSince(scope, since, limit), signal),
    token: (signal) => read(() => engine.token(), signal),
    trimTombstones: (before, signal) => write(() => engine.trimTombstones(before), signal),
    verify: (signal) => read(() => engine.verify(), signal),
    sharingRows: (prefix, signal) => read(() => engine.sharingRows(prefix), signal),
    putSharing: (rows, touch, signal) => write(() => engine.putSharing(rows, touch), signal),
  }
}

export interface MemoryGroupwareDriverOptions extends GroupwareEngineOptions {
  readonly pageSize?: number
}

/** The in-memory `GroupwareDriver`: the test kit's driver and the conformance reference. Nothing is durable. */
export function createMemoryGroupwareDriver(opts: MemoryGroupwareDriverOptions = {}): GroupwareDriver {
  const accounts = new Map<AccountId, MemoryGroupwareTables>()
  const engine = new GroupwareEngine(opts)
  const pageSize = opts.pageSize ?? 500
  const runner =
    (tables: MemoryGroupwareTables): GroupwareRunner =>
    (step) =>
      // each step on its own loop turn, so a long read yields between pages as other drivers do
      new Promise((resolve, reject) =>
        setImmediate(() => {
          try {
            resolve(tables.atomic(() => runSync(step(), tables)))
          } catch (err) {
            reject(err)
          }
        }),
      )
  return {
    name: 'memory',
    async open(account, defaults, signal) {
      signal?.throwIfAborted()
      let tables = accounts.get(account)
      if (!tables) {
        tables = new MemoryGroupwareTables()
        accounts.set(account, tables)
      }
      const run = runner(tables)
      if (defaults) await run(() => engine.seed(defaults), 'write')
      return engineGroupwareDriver(account, engine, run, pageSize)
    },
    async deleteAccount(account) {
      accounts.delete(account)
    },
    async *accounts() {
      const ids = [...accounts.keys()].sort()
      for (let i = 0; i < ids.length; i += pageSize) yield ids.slice(i, i + pageSize)
    },
  }
}
