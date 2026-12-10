import { createMemoryBlobStore } from '@haraka/store'
import { blobStoreConformance } from '../../conformance/store/blob-kit.ts'

blobStoreConformance('memory', async () => ({ store: createMemoryBlobStore(), destroy: async () => {} }))
