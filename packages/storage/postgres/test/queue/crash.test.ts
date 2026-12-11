import assert from 'node:assert/strict'
import path from 'node:path'
import { after, test } from 'node:test'
import { runQueueCrashLoop } from '../../../../../conformance/server/queue/crash-kit.ts'
import { createPostgresQueueStore } from '../../src/queue/index.ts'
import { checkQueuePg } from './fixtures/check.ts'
import { freshQueue, queueDb } from './fixtures/db.ts'

const HOST_MODULE = path.join(import.meta.dirname, 'fixtures', 'host.ts')
const ITERATIONS = Number(process.env.QUEUE_CRASH_ITERATIONS ?? 5)
const db = queueDb()
after(() => db.stop())

test(`postgres queue: kill -9 under enqueue and delivery load loses no acknowledged item (${ITERATIONS} kills)`, async () => {
  const ref = await freshQueue(await db.url())
  try {
    const result = await runQueueCrashLoop({
      module: HOST_MODULE,
      ref: JSON.stringify({ url: ref.url, schema: ref.schema, dir: ref.dir }),
      iterations: ITERATIONS,
      async inspect() {
        const store = createPostgresQueueStore({ url: ref.url, schema: ref.schema, dir: ref.dir })
        await store.opened
        return store
      },
      verify: () => checkQueuePg(ref),
    })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    assert.ok(result.ledger.counts.enqueue >= ITERATIONS)
    if (process.env.QUEUE_CRASH_ITERATIONS) {
      process.stdout.write(
        `${JSON.stringify({ iterations: result.iterations, meanKillMs: result.meanKillMs, ...result.ledger.counts, acked: result.ledger.acked.size, completed: result.ledger.completed.size })}\n`,
      )
    }
  } finally {
    await ref.destroy()
  }
})
