import { createMemoryBlobStore, createMemoryDriver } from 'haraka-suite/store'
import type { StoreHarness } from './kit.ts'

/** The reference harness: the in-memory driver and blob store. */
export const memoryHarness: StoreHarness = {
  name: 'memory',
  durable: false,
  async open(opts = {}) {
    const parts = {
      driver: createMemoryDriver(opts.pageSize ? { pageSize: opts.pageSize } : {}),
      blobs: createMemoryBlobStore(),
    }
    return { ...parts, restart: async () => parts, destroy: async () => {} }
  },
}
