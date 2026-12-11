import assert from 'node:assert/strict'
import path from 'node:path'
import { after, test } from 'node:test'
import { createS3BlobStore } from 'haraka/blob-s3'
import { readBody } from '../../../../../conformance/server/queue/kit.ts'
import { type QueueHost, spawnQueueHosts } from '../../../../../conformance/server/queue/processes.ts'
import { dropSchema, freshSchema } from '../../../../../conformance/store/postgres.ts'
import { type S3Mock, startS3Mock } from '../../../../kernel/haraka/test/blob-s3/s3mock.ts'
import { createPostgresQueueStore } from '../../src/queue/index.ts'
import { queueDb } from './fixtures/db.ts'
import type { SharedRef } from './fixtures/host-s3.ts'

const HOST_MODULE = path.join(import.meta.dirname, 'fixtures', 'host-s3.ts')
const db = queueDb()
let s3: Promise<S3Mock> | undefined
after(async () => {
  await db.stop()
  await (await s3)?.stop()
})

test('a shared queue with S3 bodies: host B delivers what host A queued', async () => {
  s3 ??= startS3Mock('haraka-v4-qpg-s3mock')
  const { endpoint } = await s3
  const ref: SharedRef = {
    url: await db.url(),
    schema: freshSchema(),
    s3: { endpoint, bucket: `qpg-${process.pid}`, accessKeyId: 'test', secretAccessKey: 'test', forcePathStyle: true },
  }
  await createS3BlobStore(ref.s3).client.createBucket()
  const [a, b] = (await spawnQueueHosts(HOST_MODULE, JSON.stringify(ref), 2)) as [QueueHost, QueueHost]
  const here = createPostgresQueueStore({
    url: ref.url,
    schema: ref.schema,
    shared: true,
    sharedBodies: true,
    blobs: createS3BlobStore(ref.s3),
  })
  try {
    const [id] = (await a.enqueue(['r@far.example'], 'Subject: shared\r\n\r\nbody\r\n')) as string[]
    assert.equal(await readBody(await here.body(id as never)), 'Subject: shared\r\n\r\nbody\r\n')
    assert.deepEqual(await b.drain('far.example'), [id])
    assert.deepEqual(
      b.events.map((e) => [e.id, e.event]),
      [[id, 'delivered']],
    )
    assert.equal(await here.get(id as never), null)
  } finally {
    await here.close()
    await a.stop()
    await b.stop()
    await dropSchema(ref.url, ref.schema)
  }
})
