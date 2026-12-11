import { createMemoryBlobStore } from 'haraka-suite/store'
import { blobStoreConformance } from '../../conformance/store/blob-kit.ts'

blobStoreConformance('memory', async () => ({ store: createMemoryBlobStore(), destroy: async () => {} }))
