import { createHash } from 'node:crypto'
import type { AccountId, BlobId, Cancellable } from 'haraka/core'
import { bytesStream } from 'haraka/core/blob'
import {
  type ApplyOptions,
  type ApplyResult,
  type BlobRef,
  type ByteRange,
  type FileNode,
  type FileNodeId,
  FilesError,
  type FilesBeacon,
  type FilesQuota,
  type FilesService,
  type FilesToken,
  type FileOp,
  type FileStore,
  type OpenedFile,
  type OpResult,
  type Page,
  PURGE_BATCH,
  type PutOptions,
  type PutResult,
  type PutTarget,
  type WalkOptions,
} from '#files'
import type { FileAclRow, FileSubscriptionRow } from '../core/files-tables.ts'
import { isResyncBeacon } from '../beacon.ts'
import type { BlobStore } from '../blob.ts'
import type { ChangeBeacon } from '../changes.ts'
import type { LegalHold } from '../hold.ts'
import type { Notifier } from '../notifier.ts'
import { filesError } from './driver.ts'
import type {
  AclChain,
  EngineApplyResult,
  EngineOp,
  FilesAccountDriver,
  FilesDriver,
  FilesWriteLimits,
} from './types.ts'

export interface FilesServiceOptions {
  readonly driver: FilesDriver
  /** Holds the bytes; with `forAccount` each account's bytes live in its own shard. */
  readonly blobs: BlobStore
  /**
   * Carries the beacons, mapped onto mail's `ChangeBeacon` so every notifier driver works unchanged. Give it an instance
   * or channel of its own; `filesBeaconAccount` keeps the two apart on a shared one anyway.
   */
  readonly notifier: Notifier
  /** `files.ini [limits] max_file_size`; the 2 GiB default. */
  readonly maxFileSize?: number
  /** `files.ini [limits] max_nodes`; null or 0 for no limit. */
  readonly maxNodes?: number | null
  /** `files.ini [trash] keep` in ms; 0 keeps for ever. */
  readonly trashKeep?: number
  /**
   * The shared quota pool: what mail, calendars and contacts use of the account, and the pool's limit (the directory's
   * STORAGE limit; null for none). Without it files have no quota.
   */
  readonly pool?: (
    account: AccountId,
    signal?: Cancellable,
  ) => Promise<{ readonly used: number; readonly limit: number | null }>
  /**
   * Legal hold: a held account's removed rows stay as hidden rows. The sweep hides expired Trash entries but deletes
   * no row, so their blobs stay referenced; it deletes them once the hold is released.
   */
  readonly hold?: Pick<LegalHold, 'held'>
  /** Runs before every `open`: store-sqlite keeps files in the mail account's file, which must exist first. */
  readonly ensureAccount?: (account: AccountId, signal?: Cancellable) => Promise<void>
  /** A beacon that failed to publish after its commit; the write that made the change still resolves. */
  readonly onPublishError?: (account: AccountId, err: unknown) => void
  readonly now?: () => number
}

/** The notifier account key of an account's files beacons: never a mail account's key. */
export const filesBeaconAccount = (account: AccountId) => `files:${account}` as AccountId
/** True for a beacon account `filesBeaconAccount` made. */
export const isFilesBeaconAccount = (account: AccountId) => account.startsWith('files:')

export function filesToChangeBeacon(beacon: FilesBeacon): ChangeBeacon {
  return { account: filesBeaconAccount(beacon.account), mailbox: null, modseq: beacon.token, types: ['mailbox-update'] }
}

/** A notifier's resync beacon becomes token 0: beacons may have been lost, pull from your own token. */
export function filesFromChangeBeacon(account: AccountId, beacon: ChangeBeacon): FilesBeacon {
  return { account, token: isResyncBeacon(beacon) ? 0n : beacon.modseq }
}

/** What the sharing layer needs beyond `FileStore`: the rows rights are computed from, and ACLs in a batch. */
export interface FilesAccess extends FileStore {
  aclChain(id: FileNodeId, signal?: Cancellable): Promise<AclChain | null>
  aclAll(signal?: Cancellable): Promise<readonly FileAclRow[]>
  aclFor(grantees: readonly string[], signal?: Cancellable): Promise<readonly FileAclRow[]>
  subscriptions(principal: string, signal?: Cancellable): Promise<readonly FileSubscriptionRow[]>
  setSubscription(principal: string, dir: FileNodeId, subscribed: boolean, signal?: Cancellable): Promise<FilesToken>
  /** `apply` with ACL ops; `unshared` lists the directories whose ACL entries ended with their destruction. */
  applyOps(
    ops: readonly EngineOp[],
    opts: ApplyOptions,
    refused?: ReadonlyMap<number, FilesError>,
  ): Promise<EngineApplyResult>
}

export interface StoreFilesService extends FilesService {
  /** The system's view with the rows `FilesView` reads. */
  openAccess(account: AccountId, signal?: Cancellable): Promise<FilesAccess>
}

const DEFAULT_MAX_FILE_SIZE = 2 * 1024 ** 3
const SYSTEM = { protocol: 'system', principal: null, session: null } as const
const PAGE = 500

const fail = (code: ConstructorParameters<typeof FilesError>[0], message: string) => new FilesError(code, message)

/** `FilesService` over a `FilesDriver`: blobs, limits, quota, beacons after commit, the sweep. */
export function createFilesService(opts: FilesServiceOptions): StoreFilesService {
  const { driver, notifier } = opts
  const now = opts.now ?? Date.now
  const maxFileSize = opts.maxFileSize ?? DEFAULT_MAX_FILE_SIZE
  const maxNodes = opts.maxNodes || null
  const blobsFor = (account: AccountId): BlobStore => opts.blobs.forAccount?.(account) ?? opts.blobs

  function access(account: AccountId, d: FilesAccountDriver): FilesAccess {
    const blobs = blobsFor(account)
    const limits = async (signal?: Cancellable): Promise<FilesWriteLimits> => {
      const pool = await opts.pool?.(account, signal)
      return {
        maxFileSize,
        maxNodes,
        storage: pool && pool.limit !== null ? Math.max(0, pool.limit - pool.used) : null,
        held: (await opts.hold?.held(account, signal)) === true,
      }
    }
    const publish = async (token: FilesToken) => {
      try {
        await notifier.publish(filesToChangeBeacon({ account, token }))
      } catch (err) {
        // the write is committed: watchers catch up from their token at their next beacon or resync
        opts.onPublishError?.(account, err)
      }
      return token
    }

    /** The blob as the store holds it: size from the store, bytes from another account's shard when `from` says so. */
    const committed = async (ref: BlobRef, signal?: Cancellable): Promise<BlobRef> => {
      let size = await blobs.size(ref.id, signal)
      if (size === null && ref.from !== undefined && ref.from !== account) {
        const source = blobsFor(ref.from)
        if (await source.has(ref.id, signal)) {
          const writer = blobs.writer(signal)
          try {
            for await (const chunk of await source.get(ref.id, undefined, signal)) await writer.write(chunk)
          } catch (err) {
            await writer.abort()
            throw err
          }
          size = (await writer.commit(signal)).size
        }
      }
      if (size === null) throw fail('FILES_BLOB_MISSING', `blob ${ref.id} is not stored`)
      return { id: ref.id, size }
    }

    const applyOps = async (
      ops: readonly EngineOp[],
      o: ApplyOptions,
      refused?: ReadonlyMap<number, FilesError>,
    ): Promise<EngineApplyResult> => {
      const { signal, ...engine } = o
      const forced = new Map<number, FilesError>(refused)
      const resolved = [...ops]
      for (const [i, op] of ops.entries()) {
        if ((op.op !== 'create' && op.op !== 'set-content') || forced.has(i)) continue
        try {
          resolved[i] = { ...op, blob: await committed(op.blob, signal) }
        } catch (err) {
          if (!(err instanceof FilesError)) throw err
          if (o.atomic) throw err
          forced.set(i, err)
        }
      }
      let r: EngineApplyResult
      try {
        r = await d.apply(resolved, engine, await limits(signal), forced, signal)
      } catch (err) {
        throw filesError(err)
      }
      if (r.newToken !== r.oldToken) await publish(r.newToken)
      return r
    }

    const apply = async (ops: readonly FileOp[], o: ApplyOptions): Promise<ApplyResult> => {
      const { unshared: _unshared, ...r } = await applyOps(ops, o)
      return r
    }

    const one = async (op: FileOp, o: ApplyOptions): Promise<OpResult> => {
      const r = (await apply([op], o)).results[0]
      return r as OpResult
    }

    const manyOf = async (ops: readonly FileOp[], o: ApplyOptions): Promise<readonly OpResult[]> =>
      (await apply(ops, o)).results

    async function* pages(dir: FileNodeId, signal?: Cancellable): AsyncGenerator<readonly FileNode[]> {
      let after: string | undefined
      for (;;) {
        const page: Page<FileNode> = await d.list(dir, { ...(after ? { after } : {}), limit: PAGE }, signal)
        if (page.items.length) yield page.items
        if (page.next === null) return
        after = page.next
      }
    }

    const store: FilesAccess = {
      account,
      root: (signal) => d.root(signal),
      trashRoot: (signal) => d.trashRoot(signal),
      get: (ids, signal) => d.get(ids, signal),
      child: (parent, name, signal) => d.child(parent, name, signal),
      list: (parent, page, signal) => d.list(parent, page, signal),
      resolve: (from, segments, signal) => d.resolve(from, segments, signal),
      ancestors: (id, signal) => d.ancestors(id, signal),
      async *walk(from, o: WalkOptions, signal) {
        const trash = (await d.trashRoot(signal)).id
        const maxDepth = o.maxDepth ?? Number.POSITIVE_INFINITY
        const enter = (n: FileNode, depth: number) =>
          n.type === 'directory' && depth < maxDepth && (o.trashed === true || n.id !== trash)
        let batch: FileNode[] = []
        const flushable = () => batch.length >= PAGE
        async function* tree(dir: FileNodeId, depth: number): AsyncGenerator<readonly FileNode[]> {
          for await (const page of pages(dir, signal))
            for (const node of page) {
              batch.push(node)
              if (flushable()) {
                yield batch
                batch = []
              }
              if (enter(node, depth)) yield* tree(node.id, depth + 1)
            }
        }
        if (o.order === 'tree') yield* tree(from, 1)
        else {
          let level: FileNodeId[] = [from]
          for (let depth = 1; level.length > 0 && depth <= maxDepth; depth++) {
            const next: FileNodeId[] = []
            for (const dir of level)
              for await (const page of pages(dir, signal))
                for (const node of page) {
                  batch.push(node)
                  if (enter(node, depth)) next.push(node.id)
                  if (flushable()) {
                    yield batch
                    batch = []
                  }
                }
            level = next
          }
        }
        if (batch.length) yield batch
      },
      query: (q, window, signal) => d.query(q, window, signal),
      nodesByBlob: (blob, limit, signal) => d.nodesByBlob(blob, limit, signal),
      usage: (signal) => d.usage(signal),
      async quota(signal): Promise<FilesQuota> {
        const files = await d.usage(signal)
        const pool = await opts.pool?.(account, signal)
        const used = (pool?.used ?? 0) + files.bytes
        const limit = pool?.limit ?? null
        return { used, limit, available: limit === null ? null : Math.max(0, limit - used), files, maxNodes }
      },
      token: (signal) => d.token(signal),
      changesSince: (scope, since, limit, signal) => d.changesSince(scope, since, limit, signal),
      watch: (listener, signal) =>
        notifier.subscribe(
          filesBeaconAccount(account),
          { type: 'account' },
          (b) => listener(filesFromChangeBeacon(account, b)),
          signal,
        ),

      async read(id, range, signal): Promise<OpenedFile> {
        const node = (await d.get([id], signal))[0]
        if (!node) throw fail('FILES_NO_NODE', `node ${id} does not exist`)
        if (node.type === 'directory') throw fail('FILES_IS_DIRECTORY', `${node.name} is a directory`)
        const span: ByteRange = range
          ? {
              start: Math.min(range.start, node.size),
              end: Math.max(Math.min(range.end, node.size), Math.min(range.start, node.size)),
            }
          : { start: 0, end: node.size }
        if (span.end === span.start) return { node, range: span, stream: bytesStream(new Uint8Array(0)) }
        try {
          const whole = span.start === 0 && span.end === node.size
          return { node, range: span, stream: await blobs.get(node.blob as BlobId, whole ? undefined : span, signal) }
        } catch (err) {
          throw filesError(err)
        }
      },

      async put(target: PutTarget, body, o: PutOptions): Promise<PutResult> {
        const signal = o.signal
        const lim = await limits(signal)
        if (o.size !== undefined && o.size > lim.maxFileSize)
          throw fail('FILES_TOO_BIG', `a file is at most ${lim.maxFileSize} bytes`)
        const engine = {
          ...(o.mediaType !== undefined ? { mediaType: o.mediaType } : {}),
          ...(o.if ? { if: o.if } : {}),
          ...(o.lockTokens ? { lockTokens: o.lockTokens } : {}),
          origin: o.origin,
          ...(o.modified !== undefined ? { modified: o.modified } : {}),
        }
        try {
          await d.checkPut(target, o.size ?? null, engine, lim, signal)
          // bytes that replace a file's bytes only add the difference
          const held = target.id
            ? (await d.get([target.id], signal))[0]
            : await d.child(target.parent as FileNodeId, target.name as string, signal)
          const room =
            lim.storage === null
              ? Number.POSITIVE_INFINITY
              : lim.storage - (await d.usage(signal)).bytes + (held?.size ?? 0)
          const writer = blobs.writer(signal)
          const digest = o.sha256 === undefined ? null : createHash('sha256')
          let total = 0
          let ref: BlobRef
          try {
            for await (const chunk of body as AsyncIterable<Uint8Array>) {
              signal?.throwIfAborted()
              total += chunk.byteLength
              if (total > lim.maxFileSize) throw fail('FILES_TOO_BIG', `a file is at most ${lim.maxFileSize} bytes`)
              if (total > room) throw fail('FILES_OVER_QUOTA', 'the storage quota is full')
              digest?.update(chunk)
              await writer.write(chunk)
            }
            if (digest && digest.digest('hex') !== o.sha256?.toLowerCase())
              throw fail('FILES_DIGEST', 'the sha-256 digest differs from the received bytes')
            const written = await writer.commit(signal)
            ref = { id: written.id, size: written.size }
          } catch (err) {
            await writer.abort()
            throw err
          }
          const r = await d.put(target, ref, engine, lim, signal)
          await publish(r.token)
          return { node: r.node, created: r.created }
        } catch (err) {
          throw filesError(err)
        }
      },
      blobWriter: (signal) => blobs.writer(signal),

      apply,
      async mkdir(parent, name, o) {
        const r = (await apply([{ op: 'mkdir', parent, name }], { ...o, atomic: true })).results[0]
        return (r as { node: FileNode }).node
      },
      move: (id, to, o) => one({ op: 'update', id, patch: { parent: to.parent, name: to.name } }, o),
      copy: (id, to, { recursive, ...o }) => one({ op: 'copy', id, parent: to.parent, name: to.name, recursive }, o),
      trash: (ids, o) =>
        manyOf(
          ids.map((id) => ({ op: 'trash', id })),
          o,
        ),
      restore: (ids, o) =>
        manyOf(
          ids.map((id) => ({ op: 'restore', id })),
          o,
        ),
      destroy: (ids, recursive, o) =>
        manyOf(
          ids.map((id) => ({ op: 'destroy', id, recursive })),
          o,
        ),

      async lock(target, req, o) {
        const signal = o.signal
        const { signal: _signal, ...engine } = o
        let empty: BlobRef = { id: '' as BlobId, size: 0 }
        if ('name' in target && !(await d.child(target.parent, target.name, signal))) {
          const writer = blobs.writer(signal)
          const written = await writer.commit(signal)
          empty = { id: written.id, size: 0 }
        }
        try {
          const r = await d.lock(target, req, empty, engine, await limits(signal), signal)
          if (r.token !== null) await publish(r.token)
          return { lock: r.lock, created: r.created }
        } catch (err) {
          throw filesError(err)
        }
      },
      refreshLock: (token, principal, timeout, signal) => d.refreshLock(token, principal, timeout, signal),
      unlock: (token, principal, signal) => d.unlock(token, principal, signal),
      locksOn: (id, signal) => d.locksOn(id, signal),
      locksRootedAt: (ids, signal) => d.locksRootedAt(ids, signal),

      async verify(signal) {
        const problems = [...(await d.verify(signal))]
        for await (const page of d.blobs(signal))
          for (const id of page) if (!(await blobs.has(id, signal))) problems.push(`blob-missing: ${id}`)
        return problems
      },

      aclChain: (id, signal) => d.aclChain(id, signal),
      aclAll: (signal) => d.aclAll(signal),
      aclFor: (grantees, signal) => d.aclFor(grantees, signal),
      subscriptions: (principal, signal) => d.subscriptions(principal, signal),
      async setSubscription(principal, dir, subscribed, signal) {
        return publish(await d.setSubscription(principal, dir, subscribed, signal))
      },
      applyOps,
    }
    return store
  }

  const openDriver = async (account: AccountId, seed: boolean, signal?: Cancellable) => {
    await opts.ensureAccount?.(account, signal)
    try {
      return await driver.open(account, seed, signal)
    } catch (err) {
      throw filesError(err)
    }
  }

  return {
    async open(account, signal) {
      return access(account, await openDriver(account, true, signal))
    },
    openAccess: async (account, signal) => access(account, await openDriver(account, true, signal)),
    deleteAccount: (account, signal) => driver.deleteAccount(account, signal),
    async trimTombstones(account, before, signal) {
      return (await driver.open(account, false, signal)).trimTombstones(before, signal)
    },
    accounts: (signal) => driver.accounts(signal),
    async sweep(account, signal) {
      const d = await driver.open(account, false, signal)
      const store = access(account, d)
      if (opts.trashKeep) {
        // a tree too big to destroy in one commit stays until its members are removed
        const ids = await d.expiredTrash(now() - opts.trashKeep, PURGE_BATCH, signal)
        if (ids.length) await store.destroy(ids, true, { onExists: 'fail', origin: SYSTEM, atomic: false })
      }
      let purged = 0
      let freedBytes = 0
      // asked before each batch: a hold placed during a long sweep stops it
      while (!(await opts.hold?.held(account, signal))) {
        const r = await d.purge(PURGE_BATCH, signal)
        if (r.purged === 0) break
        purged += r.purged
        freedBytes += r.freedBytes
      }
      return { purged, freedBytes }
    },
    async *blobs(account, signal) {
      yield* (await driver.open(account, false, signal)).blobs(signal)
    },
    async close() {},
  }
}
