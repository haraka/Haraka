import type { QueueHostModule } from '../../../../../../conformance/server/queue/host.ts'
import { createFsQueueStore } from '../../../src/queue/index.ts'

/** The FS store for the conformance host process: `ref` is the queue directory. */
export const openQueue: QueueHostModule['openQueue'] = async (ref, opts) => {
  const store = createFsQueueStore({ dir: ref, ...opts })
  await store.opened
  return store
}
