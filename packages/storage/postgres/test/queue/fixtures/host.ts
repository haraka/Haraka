import type { QueueHostModule } from '../../../../../../conformance/server/queue/host.ts'
import { createPostgresQueueStore } from '../../../src/queue/index.ts'
import type { QueueRef } from './db.ts'

/** The Postgres store for the conformance host process: `ref` is a QueueRef as JSON. */
export const openQueue: QueueHostModule['openQueue'] = async (ref, opts) => {
  const { url, schema, dir } = JSON.parse(ref) as QueueRef
  const store = createPostgresQueueStore({ url, schema, dir, ...opts })
  await store.opened
  return store
}
