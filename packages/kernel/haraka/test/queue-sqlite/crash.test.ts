import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { runQueueCrashLoop } from '../../../../../conformance/server/queue/crash-kit.ts'
import { checkQueueDb } from './fixtures/check.ts'
import { createSqliteQueueStore } from '../../src/queue-sqlite/index.ts'

const HOST_MODULE = path.join(import.meta.dirname, 'fixtures', 'host.ts')
const ITERATIONS = Number(process.env.QUEUE_CRASH_ITERATIONS ?? 5)

test(`sqlite queue: kill -9 under enqueue and delivery load loses no acknowledged item (${ITERATIONS} kills)`, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-sqlite-crash-'))
  try {
    const result = await runQueueCrashLoop({
      module: HOST_MODULE,
      ref: dir,
      iterations: ITERATIONS,
      async inspect() {
        const store = createSqliteQueueStore({ dir })
        await store.opened
        return store
      },
      verify: () => checkQueueDb(dir),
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
    await fs.rm(dir, { recursive: true, force: true })
  }
})
