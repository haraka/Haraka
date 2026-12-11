import type { QueueHostModule } from '../../../../../../conformance/server/queue/host.ts'
import { createSqliteQueueStore } from '../../../src/queue-sqlite/index.ts'

/** The SQLite store for the conformance host process: `ref` is the queue directory. */
export const openQueue: QueueHostModule['openQueue'] = async (ref, opts) => {
  const store = createSqliteQueueStore({ dir: ref, ...opts })
  await store.opened
  return store
}
