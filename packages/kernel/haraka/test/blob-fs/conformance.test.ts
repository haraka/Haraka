import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { blobStoreConformance } from '../../../../../conformance/store/blob-kit.ts'
import { createFsBlobStore } from '../../src/blob-fs/index.ts'

blobStoreConformance('fs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blob-fs-'))
  const store = await createFsBlobStore({ dir, pageSize: 7 })
  return { store, destroy: () => fs.rm(dir, { recursive: true, force: true }) }
})
