import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { blobStoreConformance } from '../../../../../conformance/store/blob-kit.ts'
import { createPackBlobStore } from '../../src/blob-pack/index.ts'

blobStoreConformance('pack', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blobpack-kit-'))
  const store = await createPackBlobStore({ dir, pageSize: 7 })
  return { store, destroy: () => fs.rm(dir, { recursive: true, force: true }) }
})

blobStoreConformance('pack, small segments and spool', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blobpack-kit-'))
  const store = await createPackBlobStore({ dir, pageSize: 3, segmentBytes: 4096, spoolBytes: 100, batchBytes: 1000 })
  return { store, destroy: () => fs.rm(dir, { recursive: true, force: true }) }
})
