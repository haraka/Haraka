import { createHash, randomUUID } from 'node:crypto'
import fsp, { type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import type { BlobId, Cancellable } from 'haraka/core'
import { type BlobStore, type BlobWriter, type BlobWriteResult, bytesStream, StoreError } from '#store'
import { type BatchEntry, Catalog, type SegmentRow } from './catalog.ts'
import { decodeHeader, encodeHeader, HEADER_BYTES, hashAt, MOVED, readAt, scanRecords } from './record.ts'

const HASH = /^[0-9a-f]{64}$/
const SEGMENT_FILE = /^(\d{10})\.seg$/
const SPOOL = '.spool'
const COPY_CHUNK = 1 << 20
const READ_CACHE_LIMIT = 16
const SMALL_READ_BYTES = 64 * 1024
/** How often a process that reads nothing still drops handles of segments retired elsewhere. */
const RETIRED_SWEEP_MS = 60_000

export interface PackBlobStoreOptions {
  readonly dir: string
  /** The active segment is sealed once it reaches this size. Default 64 MiB. */
  readonly segmentBytes?: number
  /** A writer holds this many bytes in memory, then spools to `<dir>/tmp`. Default 1 MiB. */
  readonly spoolBytes?: number
  /** Most bytes one batch (one fsync) carries. Default 16 MiB. */
  readonly batchBytes?: number
  /** `sweep` compacts a sealed segment whose live bytes are below this share of its size. Default 0.5. */
  readonly compactBelow?: number
  /** ids per `list` page */
  readonly pageSize?: number
  /**
   * Makes a batch's written bytes durable before it is indexed. Default: fsync of the segment (F_FULLFSYNC on macOS).
   * A store-sqlite client's `syncFile` runs it in the store process's commit round instead, so a node has one
   * fsync stream and no COMMIT waits on another process's F_FULLFSYNC.
   */
  readonly sync?: (file: string) => Promise<void>
  /**
   * Runs the catalog's WAL checkpoints (a store-sqlite client's `checkpointFile`: in a store process). Given, this
   * process turns SQLite's automatic checkpoint off, whose page copies and fsyncs ran inside a COMMIT on its event
   * loop, and asks for one every `CHECKPOINT_EVERY` commits.
   */
  readonly checkpoint?: (file: string) => Promise<void>
  /**
   * False (store.ini `[main] fsync = false`): a batch is indexed without fsyncing its segment, a new segment without
   * fsyncing the directory, and the catalog runs `synchronous = OFF`. A process crash loses nothing; a power loss or
   * kernel crash can lose recent blobs and catalog rows. Recovery and compaction still sync. Default true.
   */
  readonly fsync?: boolean
  /**
   * True when this process is the sole writer of `dir` (a store process owning its exclusive shard): `commitBatch`
   * runs synchronously without cross-process lock polling (`commitBatchUnblocked`). Default false.
   */
  readonly exclusive?: boolean
}

const CHECKPOINT_EVERY = 256

export interface PackProblem {
  readonly code:
    | 'segment-missing'
    | 'segment-short'
    | 'segment-unindexed'
    | 'blob-corrupt'
    | 'blob-unreadable'
    | 'blob-lost'
  readonly detail: string
  /** The blob a `blob-*` problem is about. */
  readonly blob?: BlobId
  /** The segment a problem is in. */
  readonly segment?: number
}

export interface PackVerifyReport {
  readonly problems: readonly PackProblem[]
  readonly blobs: number
  /** Bytes of indexed blobs. */
  readonly liveBytes: number
  readonly segments: number
  /** Bytes of segment files: `liveBytes`, record headers and garbage that compaction reclaims. */
  readonly segmentBytes: number
}

export interface PackRepairReport {
  /** Rows pointed at another intact copy of their bytes. */
  readonly repointed: number
  /** Rows dropped: no intact copy left anywhere (`blob-lost` in the report). */
  readonly dropped: readonly BlobId[]
  /** The verify report after the repair. */
  readonly after: PackVerifyReport
}

export interface CompactReport {
  readonly segments: number
  readonly moved: number
  readonly freedBytes: number
}

export interface PackBlobStore extends BlobStore {
  readonly dir: string
  /** Reads every indexed blob back and checks it against its id and its record header. Read-only. */
  verify(signal?: Cancellable): Promise<PackVerifyReport>
  /** Re-indexes segments without a live owner, repoints damaged rows to intact copies, drops rows with none. */
  repair(signal?: Cancellable): Promise<PackRepairReport>
  /** Retires empty sealed segments and rewrites sparse ones (`compactBelow`); `sweep` starts one after deleting. */
  compact(signal?: Cancellable): Promise<CompactReport>
}

const io = (err: unknown) =>
  err instanceof StoreError
    ? err
    : new StoreError('BLOB_IO', `blob store: ${(err as Error).message}`, { cause: err, temporary: true })
const missing = (id: BlobId) => new StoreError('BLOB_NOT_FOUND', `blob ${id} not found`)
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code
/** A segment shorter than its index says (`segment-short`): fewer bytes than the size the caller announced. */
const cutShort = (id: BlobId, where: string) =>
  new StoreError('BLOB_IO', `blob ${id}: the record at ${where} is cut short`)
const whole = (bytes: Buffer, want: number, id: BlobId, where: string) => {
  if (bytes.length < want) throw cutShort(id, where)
  return bytes
}
const hexOf = (id: Buffer) => id.toString('hex') as BlobId

async function fsyncDir(dir: string): Promise<void> {
  const handle = await fsp.open(dir, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function openIfExists(file: string, flags: string): Promise<FileHandle | null> {
  try {
    return await fsp.open(file, flags)
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return null
    throw err
  }
}

/** Bytes of a record payload: in memory, or in a file (a writer's spool, a segment being compacted). */
type Source = { readonly chunks: readonly Buffer[] } | { readonly handle: FileHandle; readonly offset: number }

interface Queued {
  readonly entry:
    | { readonly kind: 'new' }
    | { readonly kind: 'move'; readonly from: { segment: number; offset: number } }
  readonly id: Buffer
  readonly length: number
  readonly source: Source
  resolve(done: boolean): void
  reject(err: unknown): void
}

interface Active {
  readonly id: number
  readonly handle: FileHandle
  size: number
}

/**
 * The process's start of the machine's boot, to tell a reboot from a live owner whose pid was reused. A wrong
 * verdict costs a retry, never a blob: see `Catalog.commitBatch`.
 */
const BOOT_MS = Date.now() - os.uptime() * 1000
const liveOwners = new Set<string>()
/** Spool files of this process's open writers, across every store instance in it. */
const openSpools = new Set<string>()
const SPOOL_NAME = /^(\d+)\.(\d+)\.[0-9a-f-]+\.spool$/

function ownerAlive(owner: string): boolean {
  const [pid, boot] = owner.split(':').map(Number)
  if (Math.abs((boot as number) - BOOT_MS) > 60_000) return false
  if (pid === process.pid) return liveOwners.has(owner)
  try {
    process.kill(pid as number, 0)
    return true
  } catch (err) {
    return codeOf(err) === 'EPERM'
  }
}

/**
 * Content-addressed blobs appended to shared segment files, indexed in SQLite (`<dir>/index.sqlite`).
 * Commits are grouped: records queued while one batch is written and fsynced go out together in the next, so
 * concurrent deliveries share one fsync (F_FULLFSYNC on macOS: libuv's `fsync`). A commit resolves only after its
 * batch is fsynced and indexed. Several processes may open one directory; each appends to its own active segment.
 *
 * `sweep` deletes index rows (`referenced` rejects the id and it is older than `graceMs`; a commit of bytes already
 * stored refreshes the age), then starts a compaction in the background: live records of sparse sealed segments are copied forward through the
 * same batches, their rows moved, and the old file unlinked only after a durable commit shows no row points into it.
 * An open read keeps its file descriptor, so a reader never sees a segment vanish mid-stream.
 */
export async function createPackBlobStore(options: PackBlobStoreOptions): Promise<PackBlobStore> {
  const dir = path.resolve(options.dir)
  const segDir = path.join(dir, 'segments')
  const tmp = path.join(dir, 'tmp')
  const segmentBytes = options.segmentBytes ?? 64 * 2 ** 20
  const spoolBytes = options.spoolBytes ?? 2 ** 20
  const batchBytes = options.batchBytes ?? 16 * 2 ** 20
  const compactBelow = options.compactBelow ?? 0.5
  const pageSize = options.pageSize ?? 1000
  await fsp.mkdir(segDir, { recursive: true })
  await fsp.mkdir(tmp, { recursive: true })

  const catalogFile = path.join(dir, 'index.sqlite')
  const fsync = options.fsync ?? true
  const catalog = new Catalog(catalogFile, { fsync })
  if (options.checkpoint) catalog.db.exec('PRAGMA wal_autocheckpoint = 0')
  let commits = 0
  let checkpointing = false
  const checkpointSoon = () => {
    if (!options.checkpoint || ++commits < CHECKPOINT_EVERY || checkpointing) return
    commits = 0
    checkpointing = true
    // a failed checkpoint is tried again after the next CHECKPOINT_EVERY commits; the WAL only grows meanwhile
    void options
      .checkpoint(catalogFile)
      .catch(() => undefined)
      .finally(() => {
        checkpointing = false
      })
  }
  const owner = `${process.pid}:${BOOT_MS}:${randomUUID()}`
  liveOwners.add(owner)
  const segPath = (id: number) => path.join(segDir, `${String(id).padStart(10, '0')}.seg`)
  const inflight = new Map<string, Promise<void>>()
  const queue: Queued[] = []
  let active: Active | null = null
  let flushing: Promise<void> | null = null
  let closed = false

  /** Bounded LRU of read-only segment handles; refcounted so eviction or close waits for active reads. */
  interface CachedRead {
    readonly handle: FileHandle
    refs: number
    closing: boolean
  }
  const readCache = new Map<number, CachedRead>()
  const closingReads = new Set<Promise<void>>()

  function finishClose(entry: CachedRead): void {
    const p = entry.handle.close().catch(() => undefined)
    closingReads.add(p)
    void p.finally(() => closingReads.delete(p))
  }

  function evictRead(segment: number): void {
    const entry = readCache.get(segment)
    if (!entry) return
    readCache.delete(segment)
    entry.closing = true
    if (entry.refs === 0) finishClose(entry)
  }

  function releaseRead(entry: CachedRead): void {
    entry.refs--
    if (entry.closing && entry.refs === 0) finishClose(entry)
  }

  /**
   * Another process sharing the directory may retire a segment and unlink its file (compaction, recovery): its blocks
   * stay allocated until every process's handle is closed, so a cached handle of a retired segment (`dead`, or its row
   * gone) is dropped as soon as this process sees that commit, and at least every RETIRED_SWEEP_MS.
   */
  function sweepRetired(): void {
    for (const id of [...readCache.keys()]) {
      const row = catalog.segment(id)
      if (row === undefined || row.state === 'dead') evictRead(id)
    }
  }
  const sweepTimer = setInterval(sweepRetired, RETIRED_SWEEP_MS)
  sweepTimer.unref()

  async function acquireRead(segment: number): Promise<CachedRead | null> {
    if (catalog.changed()) sweepRetired()
    const cached = readCache.get(segment)
    if (cached) {
      readCache.delete(segment)
      readCache.set(segment, cached)
      cached.refs++
      return cached
    }
    const handle = await openIfExists(segPath(segment), 'r')
    if (!handle) return null
    if (closed) {
      await handle.close().catch(() => undefined)
      return null
    }
    const existing = readCache.get(segment)
    if (existing) {
      existing.refs++
      await handle.close().catch(() => undefined)
      return existing
    }
    while (readCache.size >= READ_CACHE_LIMIT) evictRead(readCache.keys().next().value as number)
    const entry: CachedRead = { handle, refs: 1, closing: false }
    readCache.set(segment, entry)
    return entry
  }

  async function closeAllReads(): Promise<void> {
    for (const id of [...readCache.keys()]) evictRead(id)
    await Promise.all([...closingReads])
  }

  async function openActive(): Promise<Active> {
    for (;;) {
      const id = catalog.newSegment(owner)
      try {
        const handle = await fsp.open(segPath(id), 'wx', 0o640)
        if (fsync) await fsyncDir(segDir)
        return { id, handle, size: 0 }
      } catch (err) {
        catalog.forget(id)
        // A file whose row a power loss took: it is adopted by the next maintenance pass, so take the next id.
        if (codeOf(err) !== 'EEXIST') throw err
      }
    }
  }

  async function dropActive(): Promise<void> {
    const a = active
    active = null
    if (!a) return
    catalog.seal(a.id)
    await a.handle.close()
  }

  async function writeAll(handle: FileHandle, bytes: Buffer, position: number): Promise<void> {
    for (let off = 0; off < bytes.length; )
      off += (await handle.write(bytes, off, bytes.length - off, position + off)).bytesWritten
  }

  /** Writes the batch at the end of the active segment; returns each record's offset and the new end. */
  async function writeRecords(seg: Active, batch: readonly Queued[]): Promise<{ offsets: number[]; end: number }> {
    let pos = seg.size
    let pending: Buffer[] = []
    let pendingAt = pos
    const flushPending = async () => {
      await writeAll(seg.handle, Buffer.concat(pending), pendingAt)
      pending = []
      pendingAt = pos
    }
    const offsets: number[] = []
    for (const q of batch) {
      offsets.push(pos)
      pending.push(encodeHeader(q.id, q.length, q.entry.kind === 'move' ? MOVED : 0))
      pos += HEADER_BYTES
      if ('chunks' in q.source) {
        pending.push(...q.source.chunks)
        pos += q.length
        continue
      }
      await flushPending()
      for (let done = 0; done < q.length; ) {
        const chunk = await readAt(q.source.handle, q.source.offset + done, Math.min(COPY_CHUNK, q.length - done))
        if (chunk.length === 0) throw new Error('source ended early')
        await writeAll(seg.handle, chunk, pos)
        pos += chunk.length
        done += chunk.length
      }
      pendingAt = pos
    }
    await flushPending()
    return { offsets, end: pos }
  }

  async function writeBatch(batch: Queued[]): Promise<void> {
    for (;;) {
      let seg: Active | null = null
      try {
        seg = active ??= await openActive()
        const { offsets, end } = await writeRecords(seg, batch)
        if (fsync) await (options.sync ? options.sync(segPath(seg.id)) : seg.handle.sync())
        const entries: BatchEntry[] = batch.map((q, i) =>
          q.entry.kind === 'new'
            ? { kind: 'new', id: q.id, offset: offsets[i] as number, length: q.length }
            : { kind: 'move', id: q.id, offset: offsets[i] as number, from: q.entry.from },
        )
        const seal = end >= segmentBytes
        const done = options.exclusive
          ? catalog.commitBatch(seg.id, seg.size, end, seal, entries, Date.now())
          : await catalog.commitBatchUnblocked(seg.id, seg.size, end, seal, entries, Date.now())
        if (done === null) {
          // Sealed under us by a recovery that judged this process dead: write the batch again elsewhere.
          await dropActive()
          continue
        }
        seg.size = end
        checkpointSoon()
        if (seal) await dropActive()
        for (const [i, q] of batch.entries()) q.resolve(done[i] as boolean)
        return
      } catch (err) {
        if (seg && active === seg) await dropActive().catch(() => undefined)
        for (const q of batch) q.reject(io(err))
        return
      }
    }
  }

  function takeBatch(): Queued[] {
    let bytes = 0
    let n = 0
    while (n < queue.length && (n === 0 || bytes + (queue[n] as Queued).length <= batchBytes))
      bytes += (queue[n++] as Queued).length
    return queue.splice(0, n)
  }

  async function runFlush(): Promise<void> {
    try {
      while (queue.length) await writeBatch(takeBatch())
    } finally {
      flushing = null
    }
  }

  function enqueue(q: Omit<Queued, 'resolve' | 'reject'>): Promise<boolean> {
    if (closed) return Promise.reject(new StoreError('BLOB_IO', 'blob store closed'))
    return new Promise<boolean>((resolve, reject) => {
      queue.push({ ...q, resolve, reject })
      flushing ??= runFlush()
    })
  }

  /** Dedups against bytes indexed or in flight, else queues a new record. */
  async function place(id: Buffer, size: number, source: Source): Promise<BlobWriteResult> {
    const hex = hexOf(id)
    for (;;) {
      const earlier = inflight.get(hex)
      if (earlier) {
        await earlier
        continue
      }
      if (catalog.touch(id, Date.now())) return { id: hex, size, created: false }
      const queued = enqueue({ entry: { kind: 'new' }, id, length: size, source })
      const settled = queued.then(
        () => undefined,
        () => undefined,
      )
      inflight.set(hex, settled)
      try {
        return { id: hex, size, created: await queued }
      } finally {
        inflight.delete(hex)
      }
    }
  }

  /** Locates `id` and returns a checked stream or bytes without leaking handles. */
  async function readBlob(
    id: BlobId,
    range?: { readonly start?: number; readonly end?: number },
    signal?: Cancellable,
  ): Promise<ReadableStream<Uint8Array>> {
    if (!HASH.test(id)) throw missing(id)
    const key = Buffer.from(id, 'hex')
    let last = ''
    for (;;) {
      const loc = catalog.lookup(key)
      if (!loc) throw missing(id)
      const from = Math.min(range?.start ?? 0, loc.length)
      const to = Math.min(range?.end ?? loc.length, loc.length)
      const want = Math.max(0, to - from)
      const where = `segment ${loc.segment} offset ${loc.offset}`
      if (want <= SMALL_READ_BYTES) {
        const entry = await acquireRead(loc.segment)
        if (!entry) {
          if (where === last) throw new StoreError('BLOB_IO', `blob ${id}: segment ${loc.segment} is missing`)
          last = where
          continue
        }
        try {
          // Single read of header + payload when starting at 0; two reads for non-zero range start.
          if (from === 0 && want > 0) {
            const combined = await readAt(entry.handle, loc.offset, HEADER_BYTES + want)
            const header = decodeHeader(combined.subarray(0, HEADER_BYTES))
            if (!header?.id.equals(key) || header.length !== loc.length)
              throw new StoreError('BLOB_IO', `blob ${id}: no matching record at ${where}`)
            return bytesStream(whole(combined.subarray(HEADER_BYTES), want, id, where))
          }
          const header = decodeHeader(await readAt(entry.handle, loc.offset, HEADER_BYTES))
          if (!header?.id.equals(key) || header.length !== loc.length)
            throw new StoreError('BLOB_IO', `blob ${id}: no matching record at ${where}`)
          if (want === 0) return bytesStream(new Uint8Array(0))
          return bytesStream(whole(await readAt(entry.handle, loc.offset + HEADER_BYTES + from, want), want, id, where))
        } finally {
          releaseRead(entry)
        }
      }
      const handle = await openIfExists(segPath(loc.segment), 'r')
      if (!handle) {
        // Compaction moved the row and unlinked the file between the lookup and the open: look again.
        if (where === last) throw new StoreError('BLOB_IO', `blob ${id}: segment ${loc.segment} is missing`)
        last = where
        continue
      }
      const start = loc.offset + HEADER_BYTES
      try {
        const header = decodeHeader(await readAt(handle, loc.offset, HEADER_BYTES))
        if (!header?.id.equals(key) || header.length !== loc.length)
          throw new StoreError('BLOB_IO', `blob ${id}: no matching record at ${where}`)
        if ((await handle.stat()).size < start + to) throw cutShort(id, where)
      } catch (err) {
        await handle.close()
        throw err
      }
      const stream = handle.createReadStream({ start: start + from, end: start + to - 1, signal })
      return Readable.toWeb(stream) as ReadableStream<Uint8Array>
    }
  }

  async function* list(signal?: Cancellable): AsyncGenerator<readonly BlobId[]> {
    signal?.throwIfAborted()
    let after: Buffer = Buffer.alloc(0)
    for (;;) {
      const page = catalog.page(after, pageSize)
      if (!page.length) return
      signal?.throwIfAborted()
      yield page.map(hexOf)
      after = page.at(-1) as Buffer
    }
  }

  /** Indexes the tail of a dead owner's active segment (fsynced first) and seals it. */
  async function recoverSegment(row: SegmentRow): Promise<void> {
    const handle = await openIfExists(segPath(row.id), 'r')
    if (!handle) {
      if (catalog.hasRowsIn(row.id)) catalog.seal(row.id)
      else catalog.forget(row.id)
      return
    }
    try {
      const found: { id: Buffer; offset: number; length: number }[] = []
      let end = row.end
      for await (const r of scanRecords(handle, row.end, (await handle.stat()).size)) {
        if (!r.intact) break
        if (!r.moved) found.push(r)
        end = r.offset + HEADER_BYTES + r.length
      }
      await handle.sync()
      catalog.recover(row.id, { end: row.end }, end, found, Date.now())
    } finally {
      await handle.close()
    }
  }

  /**
   * A segment file without a row: its row was lost (power loss before the index reached the disk), or the index is
   * new (`rebuildPackIndex`). Only a new index takes compaction copies: otherwise the moves that wrote them are lost
   * too, and the rows still point at the originals.
   */
  async function adopt(id: number, withMoves: boolean): Promise<void> {
    // Another process may have retired and removed it since the listing.
    const handle = await openIfExists(segPath(id), 'r')
    if (!handle) return
    try {
      const found: { id: Buffer; offset: number; length: number }[] = []
      let end = 0
      for await (const r of scanRecords(handle, 0, (await handle.stat()).size)) {
        if (r.intact && (withMoves || !r.moved)) found.push(r)
        end = r.offset + HEADER_BYTES + r.length
      }
      await handle.sync()
      catalog.recover(id, null, end, found, Date.now())
    } finally {
      await handle.close()
    }
  }

  async function removeSegmentFile(id: number): Promise<void> {
    evictRead(id)
    await fsp.rm(segPath(id), { force: true })
    await fsyncDir(segDir)
    catalog.forget(id)
  }

  /** Recovers dead owners' segments, adopts unindexed files and finishes retirements a crash interrupted. */
  async function recoverAll(): Promise<void> {
    const files = (await fsp.readdir(segDir)).flatMap((n) => {
      const m = SEGMENT_FILE.exec(n)
      return m ? [Number(m[1])] : []
    })
    const rows = catalog.segments()
    const known = new Set(rows.map((r) => r.id))
    for (const row of rows) {
      if (row.state === 'dead') await removeSegmentFile(row.id)
      else if (row.state === 'active' && !ownerAlive(row.owner)) await recoverSegment(row)
    }
    const fresh = rows.length === 0
    for (const id of files) if (!known.has(id)) await adopt(id, fresh)
  }

  async function compactSegment(id: number, signal?: Cancellable): Promise<{ moved: number; intact: boolean }> {
    const handle = await fsp.open(segPath(id), 'r')
    let moved = 0
    let intact = true
    try {
      for (let after = -1; ; ) {
        signal?.throwIfAborted()
        const rows = catalog.rowsIn(id, after, 256)
        if (!rows.length) break
        after = (rows.at(-1) as { offset: number }).offset
        const moves: Promise<boolean>[] = []
        let failure: unknown = null
        for (const r of rows) {
          const digest = await hashAt(handle, r.offset + HEADER_BYTES, r.length)
          // A damaged record stays where it is, and so does the segment: repair decides.
          if (!digest?.equals(r.id)) {
            intact = false
            continue
          }
          moves.push(
            enqueue({
              entry: { kind: 'move', from: { segment: id, offset: r.offset } },
              id: r.id,
              length: r.length,
              source: { handle, offset: r.offset + HEADER_BYTES },
            }).catch((err: unknown) => {
              failure ??= err
              return false
            }),
          )
        }
        for (const m of await Promise.all(moves)) if (m) moved++
        if (failure) throw failure
      }
    } finally {
      await handle.close()
    }
    return { moved, intact }
  }

  let compacting: Promise<CompactReport> | null = null
  /** One compaction at a time; a call during one waits for it, then runs a fresh pass. */
  async function compact(signal?: Cancellable): Promise<CompactReport> {
    signal?.throwIfAborted()
    await compacting?.catch(() => undefined)
    if (closed) throw new StoreError('BLOB_IO', 'blob store closed')
    const run = compactPass(signal).finally(() => {
      if (compacting === run) compacting = null
    })
    compacting = run
    return run
  }

  async function compactPass(signal?: Cancellable): Promise<CompactReport> {
    const live = catalog.liveBytes()
    let segments = 0
    let moved = 0
    let freedBytes = 0
    for (const row of catalog.segments()) {
      if (row.state !== 'sealed') continue
      const liveBytes = live.get(row.id) ?? 0
      if (liveBytes > 0 && liveBytes >= compactBelow * row.end) continue
      const size = (await fsp.stat(segPath(row.id)).catch(() => ({ size: 0 }))).size
      if (liveBytes > 0) {
        const r = await compactSegment(row.id, signal)
        moved += r.moved
        if (!r.intact) continue
      }
      if (!catalog.retire(row.id)) continue
      await removeSegmentFile(row.id)
      segments++
      freedBytes += size
    }
    return { segments, moved, freedBytes }
  }

  /** A spool goes when its writer's process is gone, or is this one and closed it; anything else when it is old. */
  async function removeStaleSpools(cutoff: number): Promise<void> {
    for (const name of await fsp.readdir(tmp)) {
      const file = path.join(tmp, name)
      const m = SPOOL_NAME.exec(name)
      if (m) {
        if (!openSpools.has(file) && !(Number(m[1]) !== process.pid && ownerAlive(`${m[1]}:${m[2]}`)))
          await fsp.rm(file, { force: true })
        continue
      }
      const st = await fsp.stat(file).catch(() => null)
      if (st && st.mtimeMs < cutoff) await fsp.rm(file, { force: true })
    }
  }

  async function verify(signal?: Cancellable): Promise<PackVerifyReport> {
    signal?.throwIfAborted()
    const problems: PackProblem[] = []
    const rows = new Map(catalog.segments().map((r) => [r.id, r]))
    const referenced = catalog.liveBytes()
    let blobs = 0
    let liveBytes = 0
    let fileBytes = 0
    for (const name of await fsp.readdir(segDir)) {
      const m = SEGMENT_FILE.exec(name)
      if (m && !rows.has(Number(m[1])))
        problems.push({
          code: 'segment-unindexed',
          detail: `${name} has no index row (repair adopts it)`,
          segment: Number(m[1]),
        })
    }
    for (const id of new Set([...rows.keys(), ...referenced.keys()])) {
      const row = rows.get(id)
      if (row?.state === 'dead') continue
      const handle = await openIfExists(segPath(id), 'r')
      if (!handle) {
        if (referenced.has(id))
          problems.push({ code: 'segment-missing', detail: `segment ${id} is missing`, segment: id })
        continue
      }
      try {
        const size = (await handle.stat()).size
        fileBytes += size
        if (row && size < row.end)
          problems.push({
            code: 'segment-short',
            detail: `segment ${id} is ${size} bytes, indexed to ${row.end}`,
            segment: id,
          })
        for (let after = -1; ; ) {
          signal?.throwIfAborted()
          const page = catalog.rowsIn(id, after, 256)
          if (!page.length) break
          after = (page.at(-1) as { offset: number }).offset
          for (const r of page) {
            blobs++
            liveBytes += r.length
            const header = decodeHeader(await readAt(handle, r.offset, HEADER_BYTES))
            const blob = hexOf(r.id)
            const where = `${blob} at segment ${id} offset ${r.offset}`
            if (!header?.id.equals(r.id) || header.length !== r.length)
              problems.push({
                code: 'blob-unreadable',
                detail: `${where}: no matching record header`,
                blob,
                segment: id,
              })
            else if (!(await hashAt(handle, r.offset + HEADER_BYTES, r.length))?.equals(r.id))
              problems.push({
                code: 'blob-corrupt',
                detail: `${where}: bytes do not hash to the id`,
                blob,
                segment: id,
              })
          }
        }
      } finally {
        await handle.close()
      }
    }
    return { problems, blobs, liveBytes, segments: rows.size, segmentBytes: fileBytes }
  }

  /** Finds an intact copy of each damaged id in any segment, by a full scan. */
  async function findCopies(wanted: Set<string>): Promise<Map<string, { segment: number; offset: number }>> {
    const found = new Map<string, { segment: number; offset: number }>()
    for (const row of catalog.segments()) {
      if (row.state === 'dead' || found.size === wanted.size) continue
      const handle = await openIfExists(segPath(row.id), 'r')
      if (!handle) continue
      try {
        for await (const r of scanRecords(handle, 0, Math.min(row.end, (await handle.stat()).size))) {
          const hex = hexOf(r.id)
          if (r.intact && wanted.has(hex) && !found.has(hex)) found.set(hex, { segment: row.id, offset: r.offset })
        }
      } finally {
        await handle.close()
      }
    }
    return found
  }

  async function repair(signal?: Cancellable): Promise<PackRepairReport> {
    await recoverAll()
    const before = await verify(signal)
    const damaged = new Set<string>()
    for (const p of before.problems) {
      if (p.blob) damaged.add(p.blob)
      if (p.code === 'segment-missing')
        for (const r of catalog.rowsIn(p.segment as number, -1, Number.MAX_SAFE_INTEGER)) damaged.add(hexOf(r.id))
    }
    const copies = await findCopies(damaged)
    const dropped: BlobId[] = []
    for (const hex of damaged) {
      const copy = copies.get(hex)
      const key = Buffer.from(hex, 'hex')
      if (copy) catalog.repoint(key, copy)
      else {
        catalog.delete(key)
        dropped.push(hex as BlobId)
      }
    }
    const after = await verify(signal)
    return {
      repointed: copies.size,
      dropped,
      after: {
        ...after,
        problems: [
          ...after.problems,
          ...dropped.map((blob) => ({ code: 'blob-lost' as const, detail: `${blob}: no intact copy`, blob })),
        ],
      },
    }
  }

  await recoverAll()

  return {
    name: 'pack',
    dir,
    writer(signal?: Cancellable): BlobWriter {
      const hash = createHash('sha256')
      let chunks: Buffer[] = []
      let spool: { path: string; handle: FileHandle } | null = null
      let size = 0
      let state: 'open' | 'done' = 'open'
      const open = () => {
        if (state !== 'open') throw new StoreError('BLOB_IO', 'blob writer already finished')
      }
      const discard = async () => {
        state = 'done'
        chunks = []
        if (!spool) return
        const s = spool
        spool = null
        await s.handle.close()
        await fsp.rm(s.path, { force: true })
        openSpools.delete(s.path)
      }
      return {
        async write(chunk) {
          open()
          signal?.throwIfAborted()
          try {
            if (!spool && size + chunk.length > spoolBytes) {
              const file = path.join(tmp, `${process.pid}.${BOOT_MS}.${randomUUID()}${SPOOL}`)
              openSpools.add(file)
              spool = { path: file, handle: await fsp.open(file, 'wx+', 0o640) }
              await writeAll(spool.handle, Buffer.concat(chunks), 0)
              chunks = []
            }
            if (spool) await writeAll(spool.handle, Buffer.from(chunk), size)
            else chunks.push(Buffer.from(chunk))
          } catch (err) {
            throw io(err)
          }
          hash.update(chunk)
          size += chunk.length
        },
        async commit(commitSignal?: Cancellable) {
          open()
          try {
            signal?.throwIfAborted()
            commitSignal?.throwIfAborted()
          } catch (reason) {
            await discard()
            throw reason
          }
          state = 'done'
          const id = hash.digest()
          try {
            return await place(id, size, spool ? { handle: spool.handle, offset: 0 } : { chunks })
          } catch (err) {
            throw io(err)
          } finally {
            await discard()
          }
        },
        abort: discard,
      }
    },
    async get(id, range, signal) {
      signal?.throwIfAborted()
      return readBlob(id, range, signal).catch((err: unknown) => {
        throw io(err)
      })
    },
    async has(id, signal) {
      signal?.throwIfAborted()
      return HASH.test(id) && catalog.lookup(Buffer.from(id, 'hex')) !== undefined
    },
    async size(id, signal) {
      signal?.throwIfAborted()
      if (!HASH.test(id)) return null
      return catalog.lookup(Buffer.from(id, 'hex'))?.length ?? null
    },
    async delete(id, signal) {
      signal?.throwIfAborted()
      if (HASH.test(id)) catalog.delete(Buffer.from(id, 'hex'))
    },
    list,
    async sweep(referenced, { graceMs }, signal) {
      signal?.throwIfAborted()
      const cutoff = Date.now() - graceMs
      let removed = 0
      let bytes = 0
      for (let after: Buffer = Buffer.alloc(0); ; ) {
        const page = catalog.oldPage(after, cutoff, pageSize)
        if (!page.length) break
        after = (page.at(-1) as { id: Buffer }).id
        const victims = page.filter((r) => !referenced(hexOf(r.id)))
        catalog
          .deleteOld(
            victims.map((v) => v.id),
            cutoff,
          )
          .forEach((gone, i) => {
            if (!gone) return
            removed++
            bytes += (victims[i] as { length: number }).length
          })
        signal?.throwIfAborted()
        await yieldLoop()
      }
      await removeStaleSpools(cutoff)
      await recoverAll()
      // Compaction copies bytes and can take long; the sweep's caller must not wait for it.
      if (!compacting) void compact().catch(() => undefined)
      return { removed, bytes }
    },
    verify,
    repair,
    compact,
    async close() {
      if (closed) return
      closed = true
      clearInterval(sweepTimer)
      while (compacting) await compacting.catch(() => undefined)
      await flushing
      await dropActive()
      await closeAllReads()
      liveOwners.delete(owner)
      catalog.close()
    },
  }
}
