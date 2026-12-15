import type { QueueHostModule } from '../../../../../../conformance/server/queue/host.ts'
import { createFsQueueStore } from '../../../src/queue/index.ts'

/** The FS store for the conformance host process: `ref` is its options as JSON, the queue `dir` and its mode. */
export const openQueue: QueueHostModule['openQueue'] = async (ref, opts) => {
  const store = createFsQueueStore({ ...JSON.parse(ref), ...opts })
  await store.opened
  return store
}
