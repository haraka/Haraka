import type { AccountId, BlobId, Cancellable } from 'haraka/core'
import { FilesError } from '#files'
import { StoreError } from '../errors.ts'
import { FilesEngine } from './engine.ts'
import { MemoryFilesTables } from './memory-tables.ts'
import { runFilesSync, type FilesStep } from './steps.ts'
import type { FilesAccountDriver, FilesDriver, FilesEngineOptions, FilesRunner } from './types.ts'

/**
 * A storage failure as the `FilesError` the contract promises: a `StoreError` (commit, connection, schema, a store
 * process away) becomes `FILES_CORRUPT` or `FILES_UNAVAILABLE`, temporary as it was.
 */
export function filesError(err: unknown): unknown {
  if (!(err instanceof StoreError)) return err
  return new FilesError(err.code === 'STORE_CORRUPT' ? 'FILES_CORRUPT' : 'FILES_UNAVAILABLE', err.message, {
    cause: err,
    temporary: err.temporary,
  })
}

/** A `FilesAccountDriver` over a `FilesEngine`: paging, signals and the runner. */
export function engineFilesDriver(
  account: AccountId,
  engine: FilesEngine,
  run: FilesRunner,
  pageSize: number,
): FilesAccountDriver {
  const read = async <T>(step: () => FilesStep<T>, signal?: Cancellable) => {
    signal?.throwIfAborted()
    return run(step, 'read', signal)
  }
  const write = async <T>(step: () => FilesStep<T>, signal?: Cancellable) => {
    signal?.throwIfAborted()
    return run(step, 'write', signal)
  }
  return {
    account,
    root: (signal) => read(() => engine.root(), signal),
    trashRoot: (signal) => read(() => engine.trashRoot(), signal),
    get: (ids, signal) => read(() => engine.get(ids), signal),
    child: (parent, name, signal) => read(() => engine.child(parent, name), signal),
    list: (parent, page, signal) => read(() => engine.list(parent, page), signal),
    resolve: (from, segments, signal) => read(() => engine.resolve(from, segments), signal),
    ancestors: (id, signal) => read(() => engine.ancestors(id), signal),
    nodesByBlob: (blob, limit, signal) => read(() => engine.nodesByBlob(blob, limit), signal),
    query: (q, window, signal) => read(() => engine.query(q, window), signal),
    usage: (signal) => read(() => engine.usage(), signal),
    token: (signal) => read(() => engine.token(), signal),
    changesSince: (scope, since, limit, signal) => read(() => engine.changesSince(scope, since, limit), signal),
    apply: (ops, opts, limits, forced, signal) => write(() => engine.apply(ops, opts, limits, forced), signal),
    checkPut: (target, size, opts, limits, signal) => read(() => engine.checkPut(target, size, opts, limits), signal),
    put: (target, blob, opts, limits, signal) => write(() => engine.put(target, blob, opts, limits), signal),
    lock: (target, req, empty, opts, limits, signal) =>
      write(() => engine.lock(target, req, empty, opts, limits), signal),
    refreshLock: (token, principal, timeout, signal) =>
      write(() => engine.refreshLock(token, principal, timeout), signal),
    unlock: (token, principal, signal) => write(() => engine.unlock(token, principal), signal),
    locksOn: (id, signal) => read(() => engine.locksOn(id), signal),
    locksRootedAt: (ids, signal) => read(() => engine.locksRootedAt(ids), signal),
    trimTombstones: (before, signal) => write(() => engine.trimTombstones(before), signal),
    verify: (signal) => read(() => engine.verify(), signal),
    async *blobs(signal) {
      let after: BlobId | '' = ''
      for (;;) {
        const page: BlobId[] = await read(() => engine.blobs(after, pageSize), signal)
        if (page.length) yield page
        if (page.length < pageSize) return
        after = page.at(-1) as BlobId
      }
    },
    aclChain: (id, signal) => read(() => engine.aclChain(id), signal),
    aclAll: (signal) => read(() => engine.aclAll(), signal),
    aclFor: (grantees, signal) => read(() => engine.aclFor(grantees), signal),
    subscriptions: (principal, signal) => read(() => engine.subscriptions(principal), signal),
    setSubscription: (principal, dir, subscribed, signal) =>
      write(() => engine.setSubscription(principal, dir, subscribed), signal),
    purge: (limit, signal) => write(() => engine.purge(limit), signal),
    expiredTrash: (before, limit, signal) => read(() => engine.expiredTrash(before, limit), signal),
  }
}

export interface MemoryFilesDriverOptions extends FilesEngineOptions {
  readonly pageSize?: number
}

/** The in-memory `FilesDriver`: the test kit's driver and the conformance reference. Nothing is durable. */
export function createMemoryFilesDriver(opts: MemoryFilesDriverOptions = {}): FilesDriver {
  const accounts = new Map<AccountId, MemoryFilesTables>()
  const engine = new FilesEngine(opts)
  const pageSize = opts.pageSize ?? 500
  const runner =
    (tables: MemoryFilesTables): FilesRunner =>
    (step) =>
      // each step on its own loop turn, so a long read yields between pages as other drivers do
      new Promise((resolve, reject) =>
        setImmediate(() => {
          try {
            resolve(tables.atomic(() => runFilesSync(step(), tables)))
          } catch (err) {
            reject(err)
          }
        }),
      )
  return {
    name: 'memory',
    async open(account, seed, signal) {
      signal?.throwIfAborted()
      let tables = accounts.get(account)
      if (!tables) {
        tables = new MemoryFilesTables()
        accounts.set(account, tables)
      }
      const run = runner(tables)
      if (seed) await run(() => engine.seed(), 'write')
      return engineFilesDriver(account, engine, run, pageSize)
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
