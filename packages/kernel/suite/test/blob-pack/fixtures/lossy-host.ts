import type { BlobId } from 'haraka/core'
import { type BlobStore, bytesStream } from '#store'
import { createPackBlobStore } from '../../../src/blob-pack/index.ts'

/** Planted bugs for the crash kit: deletes do nothing, some reads are torn, some blobs are lost or unlisted. */
export async function openBlobs(dir: string): Promise<BlobStore> {
  const real = await createPackBlobStore({ dir })
  return {
    name: 'lossy',
    writer: (s) => real.writer(s),
    async get(id, range, s) {
      if (!/^[0-7]/.test(id)) return real.get(id, range, s)
      const chunks: Uint8Array[] = []
      for await (const c of await real.get(id, range, s)) chunks.push(c)
      const bytes = Buffer.concat(chunks)
      bytes[0] = (bytes[0] ?? 0) ^ 1
      return bytesStream(bytes)
    },
    has: async (id: BlobId) => !/^[cd]/.test(id) && real.has(id),
    size: (id, s) => real.size(id, s),
    delete: async () => {},
    async *list(s) {
      for await (const page of real.list(s)) yield page.filter((id) => !/^[ef]/.test(id))
    },
    sweep: async () => ({ removed: 0, bytes: 0 }),
    close: () => real.close(),
  }
}
