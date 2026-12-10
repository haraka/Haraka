import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import fsp, { type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { BlobId, Cancellable } from '@haraka/core'
import { type BlobStore, type BlobWriter, type BlobWriteResult, bytesStream, StoreError } from '@haraka/core/blob'

const HASH = /^[0-9a-f]{64}$/
const SHARD = /^[0-9a-f]{2}$/
const GC_PREFIX = 'gc-'

export interface FsBlobStoreOptions {
  readonly dir: string
  /** ids per `list` page */
  readonly pageSize?: number
  /**
   * False (store.ini `[main] fsync = false`): a commit links the blob into place without fsyncing it or its directory.
   * A process crash loses nothing; a power loss or kernel crash can lose recent blobs. Default true.
   */
  readonly fsync?: boolean
}

/**
 * `sweep` safety rule: a blob is deleted only when `referenced` rejects it and its mtime is more than `graceMs` old.
 * A commit sets the mtime, and a commit of bytes already stored (`created: false`) refreshes it, so a blob whose row
 * has not committed yet stays inside the grace period. Callers must commit the referencing row within `graceMs` of
 * `commit()` resolving. Tmp files older than `graceMs` (a crash, an abandoned writer in another process) go too.
 * Run one sweep at a time per directory.
 */
export interface FsBlobStore extends BlobStore {
  readonly dir: string
}

const io = (err: unknown) =>
  new StoreError('BLOB_IO', `blob store: ${(err as Error).message}`, { cause: err, temporary: true })
const missing = (id: BlobId) => new StoreError('BLOB_NOT_FOUND', `blob ${id} not found`)
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code

async function fsyncDir(dir: string): Promise<void> {
  const handle = await fsp.open(dir, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Group commit for directory entries: a caller is covered by an fsync that starts after its call, so callers that
 * arrive while one runs share the next one.
 */
function createDirSyncer(): (dir: string) => Promise<void> {
  const state = new Map<string, { running?: Promise<void>; queued?: Promise<void> }>()
  return (d) => {
    let s = state.get(d)
    if (!s) {
      s = {}
      state.set(d, s)
    }
    const entry = s
    if (entry.queued) return entry.queued
    const start = (): Promise<void> => {
      const run = fsyncDir(d).finally(() => {
        entry.running = undefined
        if (!entry.queued) state.delete(d)
      })
      entry.running = run
      entry.queued = undefined
      return run
    }
    if (!entry.running) return start()
    entry.queued = entry.running.then(start, start)
    return entry.queued
  }
}

async function statOrNull(file: string): Promise<Stats | null> {
  try {
    return await fsp.stat(file)
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return null
    throw io(err)
  }
}

async function linkUnlessExists(from: string, to: string): Promise<boolean> {
  try {
    await fsp.link(from, to)
    return true
  } catch (err) {
    if (codeOf(err) === 'EEXIST') return false
    throw err
  }
}

/**
 * Content-addressed files at `<dir>/<ab>/<sha256>`, stored byte for byte. Write path: stream to `<dir>/tmp` while
 * hashing, fsync, hard-link into place (atomic, never replaces), fsync the shard directory (shared by concurrent
 * commits), then unlink the tmp name. A crash leaves at most tmp files and unreferenced blobs, both removed by `sweep`.
 */
export async function createFsBlobStore(options: FsBlobStoreOptions): Promise<FsBlobStore> {
  const dir = path.resolve(options.dir)
  const tmp = path.join(dir, 'tmp')
  const pageSize = options.pageSize ?? 1000
  const openTmp = new Set<string>()
  await fsp.mkdir(tmp, { recursive: true })

  const fsync = options.fsync ?? true
  const syncDir = createDirSyncer()
  const pathOf = (id: string) => path.join(dir, id.slice(0, 2), id)
  const sortedNames = async (d: string) => (await fsp.readdir(d)).sort()

  async function* list(signal?: Cancellable): AsyncGenerator<readonly BlobId[]> {
    signal?.throwIfAborted()
    let page: BlobId[] = []
    for (const shard of await sortedNames(dir)) {
      if (!SHARD.test(shard)) continue
      for (const name of await sortedNames(path.join(dir, shard))) {
        if (!HASH.test(name) || !name.startsWith(shard)) continue
        page.push(name as BlobId)
        if (page.length < pageSize) continue
        signal?.throwIfAborted()
        yield page
        page = []
      }
    }
    signal?.throwIfAborted()
    if (page.length) yield page
  }

  /**
   * A gc- file is a blob a sweep moved aside. It goes back when a writer refreshed it meanwhile, or when a crashed
   * sweep left it and it is referenced now. Returns the bytes freed, or null when restored.
   */
  async function settleMovedAside(
    file: string,
    cutoff: number,
    referenced: (id: BlobId) => boolean,
  ): Promise<number | null> {
    const st = await fsp.stat(file)
    const id = path.basename(file).slice(GC_PREFIX.length, GC_PREFIX.length + 64) as BlobId
    const restore = st.mtimeMs >= cutoff || referenced(id)
    if (restore) {
      await fsp.mkdir(path.dirname(pathOf(id)), { recursive: true })
      await linkUnlessExists(file, pathOf(id))
    }
    await fsp.rm(file)
    return restore ? null : st.size
  }

  /**
   * Refreshes the mtime of the blob already there, or fsyncs the tmp file and links it into place. Bytes already
   * stored are durable, so a duplicate skips the fsync.
   */
  async function place(handle: FileHandle, tmpPath: string, id: BlobId, size: number): Promise<BlobWriteResult> {
    const final = pathOf(id)
    for (;;) {
      try {
        const now = new Date()
        await fsp.utimes(final, now, now)
        return { id, size, created: false }
      } catch (err) {
        if (codeOf(err) !== 'ENOENT') throw err
      }
      if (fsync) await handle.sync()
      const shard = path.dirname(final)
      const made = await fsp.mkdir(shard, { recursive: true })
      // EEXIST: a concurrent writer of the same bytes won; refresh its mtime on the next pass
      if (!(await linkUnlessExists(tmpPath, final))) continue
      if (fsync) await Promise.all([syncDir(shard), made && syncDir(dir)])
      return { id, size, created: true }
    }
  }

  return {
    name: 'fs',
    dir,
    writer(signal?: Cancellable): BlobWriter {
      const hash = createHash('sha256')
      const tmpPath = path.join(tmp, `${randomUUID()}.tmp`)
      let handle: FileHandle | undefined
      let size = 0
      let state: 'open' | 'done' = 'open'
      openTmp.add(tmpPath)
      const open = () => {
        if (state !== 'open') throw new StoreError('BLOB_IO', 'blob writer already finished')
      }
      const file = async () => {
        handle ??= await fsp.open(tmpPath, 'wx', 0o640)
        return handle
      }
      const discard = async () => {
        state = 'done'
        await handle?.close()
        await fsp.rm(tmpPath, { force: true })
        openTmp.delete(tmpPath)
      }
      return {
        async write(chunk) {
          open()
          signal?.throwIfAborted()
          try {
            const h = await file()
            for (let off = 0; off < chunk.length; ) off += (await h.write(chunk, off, chunk.length - off)).bytesWritten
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
          const id = hash.digest('hex') as BlobId
          let result: BlobWriteResult
          try {
            const h = await file()
            try {
              result = await place(h, tmpPath, id, size)
            } finally {
              await h.close()
            }
          } catch (err) {
            throw io(err)
          } finally {
            await fsp.rm(tmpPath, { force: true })
            openTmp.delete(tmpPath)
          }
          return result
        },
        abort: discard,
      }
    },
    async get(id, range, signal) {
      signal?.throwIfAborted()
      if (!HASH.test(id)) throw missing(id)
      let h: FileHandle
      try {
        h = await fsp.open(pathOf(id), 'r')
      } catch (err) {
        if (codeOf(err) === 'ENOENT') throw missing(id)
        throw io(err)
      }
      if (range && range.end <= range.start) {
        await h.close()
        return bytesStream(new Uint8Array(0))
      }
      const stream = h.createReadStream({ start: range?.start, end: range && range.end - 1, signal })
      return Readable.toWeb(stream) as ReadableStream<Uint8Array>
    },
    async has(id, signal) {
      signal?.throwIfAborted()
      return HASH.test(id) && (await statOrNull(pathOf(id))) !== null
    },
    async size(id, signal) {
      signal?.throwIfAborted()
      if (!HASH.test(id)) return null
      return (await statOrNull(pathOf(id)))?.size ?? null
    },
    async delete(id, signal) {
      signal?.throwIfAborted()
      if (HASH.test(id)) await fsp.rm(pathOf(id), { force: true })
    },
    list,
    async sweep(referenced, { graceMs }, signal) {
      const cutoff = Date.now() - graceMs
      let removed = 0
      let bytes = 0
      const settle = async (file: string) => {
        const freed = await settleMovedAside(file, cutoff, referenced)
        if (freed === null) return
        removed++
        bytes += freed
      }
      for (const name of await fsp.readdir(tmp)) if (name.startsWith(GC_PREFIX)) await settle(path.join(tmp, name))
      for await (const page of list(signal)) {
        for (const id of page) {
          if (referenced(id)) continue
          const st = await statOrNull(pathOf(id))
          if (!st || st.mtimeMs >= cutoff) continue
          // Moved aside first: a writer may refresh the mtime between this stat and the delete.
          const aside = path.join(tmp, `${GC_PREFIX}${id}-${randomUUID()}`)
          await fsp.rename(pathOf(id), aside)
          await settle(aside)
        }
      }
      for (const name of await fsp.readdir(tmp)) {
        const file = path.join(tmp, name)
        if (openTmp.has(file)) continue
        const st = await statOrNull(file)
        if (st && st.mtimeMs < cutoff) await fsp.rm(file, { force: true })
      }
      return { removed, bytes }
    },
    async close() {},
  }
}
