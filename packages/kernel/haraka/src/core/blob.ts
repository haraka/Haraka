/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import type { AccountId, BlobId } from './ids.ts'
import type { Cancellable } from './signal.ts'

/*
 * The blob store contract lives in core so that haraka/blob-fs, and the SQLite queue that keeps bodies in it, need no
 * suite package: `haraka` alone runs `queue.ini store = sqlite`. haraka-suite/store re-exports all of it.
 */
export { StoreError, type StoreErrorCode } from './store-error.ts'

export interface BlobWriteResult {
  readonly id: BlobId
  readonly size: number
  /** False when identical bytes were already stored (single-instance storage). */
  readonly created: boolean
}

/** Streaming writer: APPEND literals and LMTP DATA write through it chunk by chunk (08 §4.1). */
export interface BlobWriter {
  write(chunk: Uint8Array): Promise<void>
  /** Durable before it resolves (FS: tmp → fsync → rename → fsync dir, as in the trial build). */
  commit(signal?: Cancellable): Promise<BlobWriteResult>
  abort(): Promise<void>
}

/**
 * Content-addressed bytes, written once, stored exactly as received. Drivers: `blob-fs`, `blob-s3`.
 * Contract: `id` is the sha256 of the bytes; `get` returns them byte for byte; `delete` is only called by GC for ids
 * no mail store row references.
 */
export interface BlobStore {
  readonly name: string
  /** Optional shard selector when blobs live in per-shard stores (e.g. one blob-pack per SQLite store process). */
  forAccount?(account: AccountId): BlobStore
  writer(signal?: Cancellable): BlobWriter
  /** `range` is half-open `[start, end)`. */
  get(
    id: BlobId,
    range?: { readonly start: number; readonly end: number },
    signal?: Cancellable,
  ): Promise<ReadableStream<Uint8Array>>
  has(id: BlobId, signal?: Cancellable): Promise<boolean>
  size(id: BlobId, signal?: Cancellable): Promise<number | null>
  delete(id: BlobId, signal?: Cancellable): Promise<void>
  /** For `store verify` and GC: every stored id, paged. */
  list(signal?: Cancellable): AsyncIterable<readonly BlobId[]>
  /**
   * GC's sweep: deletes every id `referenced` rejects whose age exceeds `graceMs`, and stale temporary files. A blob is
   * committed before the row that references it, so a young unreferenced blob may be an append in flight. A commit
   * of bytes that already exist resets their age, so a deduplicated append is protected the same way.
   */
  sweep(
    referenced: (id: BlobId) => boolean,
    opts: { readonly graceMs: number },
    signal?: Cancellable,
  ): Promise<{ readonly removed: number; readonly bytes: number }>
  close(): Promise<void>
}

export function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (bytes.length) controller.enqueue(bytes)
      controller.close()
    },
  })
}
