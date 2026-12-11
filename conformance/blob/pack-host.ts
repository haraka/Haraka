import { createPackBlobStore } from '#suite/blob-pack/index'
import type { BlobHostModule } from './crash-child.ts'

/** blob-pack with small segments, so a short run rotates, compacts and retires segments. */
export const openBlobs: BlobHostModule['openBlobs'] = (dir) =>
  createPackBlobStore({ dir, segmentBytes: 4 * 2 ** 20, spoolBytes: 256 * 1024, compactBelow: 0.9 })
