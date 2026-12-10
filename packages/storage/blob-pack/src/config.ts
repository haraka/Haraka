import path from 'node:path'
import type { Infer, Shape } from '@haraka/config/schema'
import type { PackBlobStoreOptions } from './store.ts'

/**
 * The `[pack]` section of `store.ini`, read when `[main] blob = pack`. A relative `dir` resolves against the
 * directory the caller passes (the server's data directory).
 */
export const packConfigShape = {
  /** The segment files and index, relative to the install root. */
  dir: 'path=blobs-pack',
  /** A segment file is sealed at this size. */
  segment_size: 'bytes=64MB',
  /** A writer holds a blob this large in memory, then spools it to `<dir>/tmp`. */
  spool_size: 'bytes=1MB',
  /** Bytes written per fsync batch (group commit). */
  batch_size: 'bytes=16MB',
  /** A sealed segment whose live share falls below this is compacted. */
  compact_below: { type: 'number', default: 0.5, min: 0, max: 1 },
} as const satisfies Shape

export type PackConfig = Infer<typeof packConfigShape>

export function packOptions(cfg: PackConfig, baseDir: string): PackBlobStoreOptions {
  return {
    dir: path.resolve(baseDir, cfg.dir),
    segmentBytes: cfg.segment_size,
    spoolBytes: cfg.spool_size,
    batchBytes: cfg.batch_size,
    compactBelow: cfg.compact_below,
  }
}
