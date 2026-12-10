import { createHash, randomUUID } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import fsp, { type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BlobId, Cancellable } from '@haraka/core'
import { type BlobStore, type BlobWriter, bytesStream, StoreError } from '@haraka/core/blob'
import { createS3Client, type S3Client, type S3ClientOptions } from './client.ts'

const HASH = /^[0-9a-f]{64}$/
const SPOOL_PREFIX = 'haraka-blob-s3-'

export interface S3BlobStoreOptions extends S3ClientOptions {
  /** key prefix, e.g. `blobs/`; the key is prefix + sha256 */
  readonly prefix?: string
  /** a writer keeps up to this many bytes in memory, then spools to a file in `tmpDir` (default 1 MiB) */
  readonly spoolBytes?: number
  readonly tmpDir?: string
  /** ids per `list` page, at most 1000 (the ListObjectsV2 maximum) */
  readonly pageSize?: number
}

/**
 * `sweep` safety rule (as blob-fs, with S3 `LastModified` as the age): an object is deleted only when `referenced`
 * rejects it and it is more than `graceMs` old. Every commit PUTs the object, also when it exists
 * (`created: false`), which resets `LastModified`. A sweep re-reads `Last-Modified` just before each DELETE; a
 * deduplicating commit that lands between that HEAD and the DELETE is the one race left, so keep `graceMs` well above
 * the time from blob commit to row commit and above the clock skew to the S3 server. Spool files in `tmpDir` older
 * than `graceMs` are removed too.
 */
export interface S3BlobStore extends BlobStore {
  readonly client: S3Client
}

const missing = (id: BlobId) => new StoreError('BLOB_NOT_FOUND', `blob ${id} not found`)

export function createS3BlobStore(opts: S3BlobStoreOptions): S3BlobStore {
  const client = createS3Client(opts)
  const prefix = opts.prefix ?? ''
  const spoolBytes = opts.spoolBytes ?? 2 ** 20
  const tmpDir = opts.tmpDir ?? os.tmpdir()
  const pageSize = Math.min(opts.pageSize ?? 1000, 1000)
  const openSpools = new Set<string>()
  const keyOf = (id: string) => prefix + id

  async function head(id: BlobId, signal?: Cancellable): Promise<Response | null> {
    if (!HASH.test(id)) return null
    const res = await client.request('HEAD', keyOf(id), { accept: [404], signal })
    return res.status === 404 ? null : res
  }

  async function* objects(signal?: Cancellable) {
    let next: string | null = null
    do {
      signal?.throwIfAborted()
      const page = await client.listPage(prefix, next, pageSize, signal)
      const ours = page.objects.filter((o) => HASH.test(o.key.slice(prefix.length)))
      if (ours.length) yield ours
      next = page.next
    } while (next)
  }

  return {
    name: 's3',
    client,
    writer(signal?: Cancellable): BlobWriter {
      const hash = createHash('sha256')
      let chunks: Uint8Array[] = []
      let size = 0
      let spool: { path: string; handle: FileHandle } | undefined
      let state: 'open' | 'done' = 'open'
      const open = () => {
        if (state !== 'open') throw new StoreError('BLOB_IO', 'blob writer already finished')
      }
      const discard = async () => {
        state = 'done'
        chunks = []
        if (!spool) return
        await spool.handle.close()
        await fsp.rm(spool.path, { force: true })
        openSpools.delete(spool.path)
      }
      return {
        async write(chunk) {
          open()
          signal?.throwIfAborted()
          hash.update(chunk)
          size += chunk.length
          if (!spool && size <= spoolBytes) {
            chunks.push(chunk.slice())
            return
          }
          try {
            if (!spool) {
              const file = path.join(tmpDir, `${SPOOL_PREFIX}${randomUUID()}.spool`)
              openSpools.add(file)
              spool = { path: file, handle: await fsp.open(file, 'wx', 0o600) }
              chunks.push(chunk)
              await spool.handle.writeFile(Buffer.concat(chunks))
              chunks = []
            } else await spool.handle.writeFile(chunk)
          } catch (err) {
            throw new StoreError('BLOB_IO', `blob spool: ${(err as Error).message}`, { cause: err, temporary: true })
          }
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
          const s = AbortSignal.any([signal, commitSignal].filter((x) => x !== undefined))
          try {
            if (spool) await spool.handle.close()
            const created = (await head(id, s)) === null
            const body = spool ? await openAsBlob(spool.path) : Buffer.concat(chunks)
            const res = await client.request('PUT', keyOf(id), { body, payloadHash: id, signal: s })
            await res.body?.cancel()
            return { id, size, created }
          } finally {
            chunks = []
            if (spool) {
              await fsp.rm(spool.path, { force: true })
              openSpools.delete(spool.path)
              spool = undefined
            }
          }
        },
        abort: discard,
      }
    },
    async get(id, range, signal) {
      if (!HASH.test(id)) throw missing(id)
      if (range && range.end <= range.start) {
        if (!(await head(id, signal))) throw missing(id)
        return bytesStream(new Uint8Array(0))
      }
      const headers: Record<string, string> = range ? { range: `bytes=${range.start}-${range.end - 1}` } : {}
      const res = await client.request('GET', keyOf(id), { headers, accept: [404, 416], signal })
      if (res.status === 404) throw missing(id)
      if (res.status === 416) {
        await res.body?.cancel()
        return bytesStream(new Uint8Array(0))
      }
      // fetch cancels an unread body once its Response is garbage collected, and the reader then sees an empty blob;
      // piping locks the body, which keeps it
      return (res.body as ReadableStream<Uint8Array>).pipeThrough(new TransformStream())
    },
    async has(id, signal) {
      return (await head(id, signal)) !== null
    },
    async size(id, signal) {
      const res = await head(id, signal)
      return res && Number(res.headers.get('content-length'))
    },
    async delete(id, signal) {
      if (HASH.test(id)) await client.request('DELETE', keyOf(id), { signal })
    },
    async *list(signal) {
      for await (const page of objects(signal)) yield page.map((o) => o.key.slice(prefix.length) as BlobId)
    },
    async sweep(referenced, { graceMs }, signal) {
      const cutoff = Date.now() - graceMs
      let removed = 0
      let bytes = 0
      for await (const page of objects(signal)) {
        for (const o of page) {
          const id = o.key.slice(prefix.length) as BlobId
          if (referenced(id) || o.lastModified >= cutoff) continue
          const res = await head(id, signal)
          if (!res || Date.parse(res.headers.get('last-modified') as string) >= cutoff) continue
          await client.request('DELETE', o.key, { signal })
          removed++
          bytes += o.size
        }
      }
      for (const name of await fsp.readdir(tmpDir)) {
        const file = path.join(tmpDir, name)
        if (!name.startsWith(SPOOL_PREFIX) || openSpools.has(file)) continue
        const st = await fsp.stat(file).catch(() => null)
        if (st && st.mtimeMs < cutoff) await fsp.rm(file, { force: true })
      }
      return { removed, bytes }
    },
    async close() {},
  }
}
