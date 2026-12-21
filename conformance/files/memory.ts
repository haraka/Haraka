import { MemoryFilesTables, runFilesSync } from 'haraka-suite/store'
import type { FilesTablesHarness } from './tables-kit.ts'

/** The reference harness: the in-memory tables, run as the engine runs them. */
export const memoryFilesTablesHarness: FilesTablesHarness = {
  name: 'memory',
  async open() {
    const tables = new MemoryFilesTables()
    return {
      run: async (step) => tables.atomic(() => runFilesSync(step(), tables)),
      destroy: async () => {},
    }
  },
}
