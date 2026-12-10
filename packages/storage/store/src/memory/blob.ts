import { createHash } from 'node:crypto'
import type { BlobId, Cancellable } from '@haraka/core'
import { type BlobStore, type BlobWriter, bytesStream } from '../blob.ts'
import { StoreError } from '../errors.ts'

const PAGE = 500

/** Content-addressed blobs in RAM, for tests and the in-memory store. */
export function createMemoryBlobStore(
  opts: { readonly now?: () => number } = {},
): BlobStore & { readonly bytes: ReadonlyMap<BlobId, Uint8Array> } {
  const now = opts.now ?? Date.now
  const bytes = new Map<BlobId, Uint8Array>()
  const touched = new Map<BlobId, number>()
  const missing = (id: BlobId) => new StoreError('BLOB_NOT_FOUND', `blob ${id} not found`)
  return {
    name: 'memory',
    bytes,
    writer(): BlobWriter {
      const hash = createHash('sha256')
      const chunks: Uint8Array[] = []
      let state: 'open' | 'done' = 'open'
      const open = () => {
        if (state !== 'open') throw new StoreError('BLOB_IO', 'blob writer already finished')
      }
      return {
        async write(chunk) {
          open()
          hash.update(chunk)
          chunks.push(chunk.slice())
        },
        async commit(signal?: Cancellable) {
          open()
          signal?.throwIfAborted()
          state = 'done'
          const id = hash.digest('hex') as BlobId
          const created = !bytes.has(id)
          if (created) bytes.set(id, Buffer.concat(chunks))
          touched.set(id, now())
          return { id, size: (bytes.get(id) as Uint8Array).length, created }
        },
        async abort() {
          state = 'done'
        },
      }
    },
    async get(id, range, signal) {
      signal?.throwIfAborted()
      const b = bytes.get(id)
      if (!b) throw missing(id)
      return bytesStream(range ? b.subarray(range.start, range.end) : b)
    },
    async has(id) {
      return bytes.has(id)
    },
    async size(id) {
      return bytes.get(id)?.length ?? null
    },
    async delete(id) {
      bytes.delete(id)
      touched.delete(id)
    },
    async sweep(referenced, { graceMs }, signal) {
      let removed = 0
      let size = 0
      for (const [id, b] of bytes) {
        signal?.throwIfAborted()
        if (referenced(id) || now() - (touched.get(id) as number) <= graceMs) continue
        bytes.delete(id)
        touched.delete(id)
        removed++
        size += b.length
      }
      return { removed, bytes: size }
    },
    async *list(signal) {
      const ids = [...bytes.keys()].sort()
      for (let i = 0; i < ids.length; i += PAGE) {
        signal?.throwIfAborted()
        yield ids.slice(i, i + PAGE)
      }
    },
    async close() {},
  }
}
