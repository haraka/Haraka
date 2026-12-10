import { randomBytes } from 'node:crypto'
import type { Cancellable } from '@haraka/core'
import type { BlobStore } from '@haraka/core/blob'

/**
 * Each body blob of the SQL stores starts with this many random bytes. Blob ids are content hashes, so two enqueues of
 * the same bytes would otherwise share a blob, and deleting it with the last item of one enqueue would race an enqueue
 * of the same bytes in another process. With the prefix a blob belongs to one enqueue only, and its reference count is
 * exact.
 */
export const NONCE_BYTES = 16

/** Where one body is in a blob: its first byte (past the nonce) and its size. */
export interface BodyPart {
  readonly at: number
  readonly size: number
}

/**
 * Streams `bodies` one after another into one new blob behind a nonce; resolves once it is durable, with each body's
 * part. One blob for a batch is one file and one fsync, however many messages it holds.
 */
export async function writeBodies(
  blobs: BlobStore,
  bodies: readonly ReadableStream<Uint8Array>[],
  signal?: Cancellable,
): Promise<{ readonly id: string; readonly parts: readonly BodyPart[] }> {
  const writer = blobs.writer(signal)
  const parts: BodyPart[] = []
  let at = 0
  try {
    await writer.write(randomBytes(NONCE_BYTES))
    for (const body of bodies) {
      const reader = body.getReader()
      let size = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          signal?.throwIfAborted()
          await writer.write(value)
          size += value.length
        }
      } catch (err) {
        await reader.cancel().catch(() => {})
        throw err
      } finally {
        reader.releaseLock()
      }
      parts.push({ at, size })
      at += size
    }
    const { id } = await writer.commit(signal)
    return { id, parts }
  } catch (err) {
    await writer.abort().catch(() => {})
    throw err
  }
}
