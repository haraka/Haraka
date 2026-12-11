import { createS3BlobStore, type S3BlobStoreOptions } from '@haraka/blob-s3'
import type { QueueHostModule } from '../../../../../../conformance/server/queue/host.ts'
import { createPostgresQueueStore } from '../../../src/queue/index.ts'

export interface SharedRef {
  readonly url: string
  readonly schema: string
  readonly s3: S3BlobStoreOptions
}

/** One host of a shared queue: the database and an S3 bucket every host reads. `ref` is a SharedRef as JSON. */
export const openQueue: QueueHostModule['openQueue'] = async (ref, opts) => {
  const { url, schema, s3 } = JSON.parse(ref) as SharedRef
  const store = createPostgresQueueStore({
    url,
    schema,
    shared: true,
    sharedBodies: true,
    blobs: createS3BlobStore(s3),
    ...opts,
  })
  await store.opened
  return store
}
