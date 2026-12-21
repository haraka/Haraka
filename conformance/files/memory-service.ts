import { createMemoryFilesDriver } from 'haraka-suite/store'
import type { FilesHarness } from './kit.ts'

/** The reference harness: the in-memory files driver. */
export const memoryFilesHarness: FilesHarness = {
  name: 'memory',
  durable: false,
  async open(opts) {
    const driver = createMemoryFilesDriver({ now: opts.now, ...(opts.pageSize ? { pageSize: opts.pageSize } : {}) })
    return { driver, restart: async () => driver, destroy: async () => {} }
  },
}
