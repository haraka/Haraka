import { createHash } from 'node:crypto'
import type { BlobId, Cancellable } from '@haraka/core'
import { SPOOL_WINDOW, Spool } from '@haraka/core/spool'
import { type MessageIndex, messageIndexer } from '@haraka/message-index'
import type { MessageSource, PendingMessage } from '@haraka/queue'

/** The message of one delivery: in memory, or re-read from its source for every pass that needs it. */
export interface MessageBytes {
  readonly size: number
  /** The whole message; null when it is too large for memory and every pass calls `open`. */
  readonly chunks: readonly Uint8Array[] | null
  /** A fresh reader of the whole message. */
  open(): Promise<ReadableStream<Uint8Array>>
  /** Releases the source once delivery is over; `open` fails afterwards. */
  close(): Promise<void>
}

export const streamOf = (chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk)
      c.close()
    },
  })

/** The refusal check's view of a message the session has not accepted yet. */
export function pendingBytes(message: PendingMessage): MessageBytes {
  return 'open' in message
    ? { size: message.size, chunks: null, open: message.open, close: async () => {} }
    : inMemory(message.chunks)
}

/** A message already in memory (the chunks as read, or a Sieve `edit`). */
export const inMemory = (chunks: readonly Uint8Array[]): MessageBytes => ({
  size: chunks.reduce((n, c) => n + c.byteLength, 0),
  chunks,
  open: async () => streamOf(chunks),
  close: async () => {},
})

export interface HoldOptions {
  /** Bytes kept in memory; a larger message is re-read for each pass. */
  readonly maxInMemory: number
  /** Where a stream that cannot be re-read is copied first: the encrypted spool. */
  readonly spoolDir: string
}

/**
 * How `deliver` holds a message of `size` bytes. Up to `maxInMemory` it stays in memory; above, every pass re-reads
 * it through `open`: from the source when it can be re-opened, else from an encrypted spool it is copied to first.
 * The size only picks the path: a message that outgrows the limit while it is read moves to the spool as well.
 */
export async function hold(
  source: MessageSource,
  size: number,
  opts: HoldOptions,
  signal?: Cancellable,
): Promise<MessageBytes> {
  let body: ReadableStream<Uint8Array>
  if (typeof source === 'object' && 'open' in source) {
    if (size > opts.maxInMemory) return { size, chunks: null, open: source.open, close: async () => {} }
    body = await source.open()
  } else body = source
  const chunks: Uint8Array[] = []
  let total = 0
  // `preventCancel`: a message that outgrows the limit is read on into the spool from the same stream
  if (size <= opts.maxInMemory) {
    for await (const chunk of body.values({ preventCancel: true })) {
      signal?.throwIfAborted()
      chunks.push(chunk)
      total += chunk.byteLength
      if (total > opts.maxInMemory) break
    }
    if (total <= opts.maxInMemory) return inMemory(chunks)
  }
  const spool = new Spool(opts.spoolDir)
  try {
    for (const c of chunks) spool.write(c)
    for await (const chunk of body.values({ preventCancel: true })) {
      signal?.throwIfAborted()
      spool.write(chunk)
      if (spool.backlog > SPOOL_WINDOW) await spool.drained(SPOOL_WINDOW / 2)
    }
    signal?.throwIfAborted()
    await spool.end()
  } catch (err) {
    await spool.close()
    throw err
  }
  return { size: spool.size, chunks: null, open: async () => spool.stream(), close: () => spool.close() }
}

/** The SHA-256 blob id and the MIME index of a message in memory. */
export function indexOfChunks(chunks: readonly Uint8Array[], internalDate: number): MessageIndex {
  const hash = createHash('sha256')
  const builder = messageIndexer.builder()
  for (const c of chunks) {
    hash.update(c)
    builder.push(c)
  }
  return builder.end({ blob: hash.digest('hex') as BlobId, internalDate })
}

/** The same index from one pass over a message that is re-read from its source. */
export async function indexOfStream(
  message: MessageBytes,
  internalDate: number,
  signal?: Cancellable,
): Promise<MessageIndex> {
  const hash = createHash('sha256')
  const builder = messageIndexer.builder()
  for await (const chunk of await message.open()) {
    signal?.throwIfAborted()
    hash.update(chunk)
    builder.push(chunk)
  }
  return builder.end({ blob: hash.digest('hex') as BlobId, internalDate })
}
