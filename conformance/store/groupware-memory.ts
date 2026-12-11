import { createMemoryGroupwareDriver } from 'haraka-suite/store'
import type { GroupwareHarness } from './groupware-kit.ts'

/** The reference harness: the in-memory groupware driver. */
export const memoryGroupwareHarness: GroupwareHarness = {
  name: 'memory',
  durable: false,
  async open(opts = {}) {
    const driver = createMemoryGroupwareDriver(opts.pageSize ? { pageSize: opts.pageSize } : {})
    return { driver, restart: async () => driver, destroy: async () => {} }
  },
}
