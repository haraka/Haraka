import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { QueueLedger, runQueueCrashLoop } from '../../../../../conformance/server/queue/crash-kit.ts'
import { request } from '../../../../../conformance/server/queue/kit.ts'
import type { QueueId } from '#core'
import { createFsQueueStore } from '../../src/queue/index.ts'
import { parseName, TMP_PREFIX } from '../../src/queue/qfile.ts'

const HOST_MODULE = path.join(import.meta.dirname, 'fixtures', 'fs-host.ts')
const ITERATIONS = Number(process.env.QUEUE_CRASH_ITERATIONS ?? 5)

/** After a kill and a reopen: every file parses, no id has two current files, temp files are gone. */
async function verifyDir(dir: string): Promise<string[]> {
  const failures: string[] = []
  const ids = new Map<string, string>()
  for (const file of await fs.readdir(dir)) {
    if (file.startsWith(TMP_PREFIX)) failures.push(`temp file left after reopen: ${file}`)
    else if (file.startsWith('error.')) failures.push(`unreadable file: ${file}`)
    else if (file !== '.suspended.json') {
      const parsed = parseName(file)
      if (parsed?.kind !== 'native') failures.push(`unexpected file ${file}`)
      else if (ids.has(parsed.name.id)) failures.push(`${parsed.name.id} in ${file} and ${ids.get(parsed.name.id)}`)
      else ids.set(parsed.name.id, file)
    }
  }
  return failures
}

test(`fs queue: kill -9 under enqueue and delivery load loses no acknowledged item (${ITERATIONS} kills)`, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-crash-'))
  try {
    const result = await runQueueCrashLoop({
      module: HOST_MODULE,
      ref: JSON.stringify({ dir }),
      iterations: ITERATIONS,
      async inspect() {
        const store = createFsQueueStore({ dir, watch: false, rescanMs: 0 })
        await store.opened
        return store
      },
      verify: () => verifyDir(dir),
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

test('the crash ledger catches lost, resurrected and altered items', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-ledger-'))
  const store = createFsQueueStore({ dir })
  try {
    const [a] = await store.enqueue(request({ rcpts: ['a@x.example'], body: 'A' }))
    const [b] = await store.enqueue(request({ rcpts: ['b@x.example'], body: 'B' }))
    const ledger = new QueueLedger()
    ledger.acked.set(a?.id as QueueId, 'not A')
    ledger.acked.set(b?.id as QueueId, 'B')
    ledger.completed.add(b?.id as QueueId)
    ledger.acked.set('lost.1' as QueueId, 'L')
    ledger.acked.set('landed.1' as QueueId, 'C')
    ledger.completing.add('landed.1' as QueueId)
    assert.deepEqual(
      (await ledger.check(store)).sort(),
      [`${a?.id} body differs`, `${b?.id} completed but still queued`, 'acknowledged lost.1 lost'].sort(),
    )
    assert.equal(ledger.completed.has('landed.1' as QueueId), true)
    // A store that lists an item twice is caught too.
    const twice = { list: async () => ({ items: [a, a], cursor: null }), body: store.body.bind(store) }
    const dup = new QueueLedger()
    assert.deepEqual(await dup.check(twice as never), [`${a?.id} listed 2 times`])
  } finally {
    await store.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('fs queue: one kill without a store-specific check', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-crash1-'))
  try {
    const result = await runQueueCrashLoop({
      module: HOST_MODULE,
      ref: JSON.stringify({ dir }),
      iterations: 1,
      inspect: async () => createFsQueueStore({ dir, watch: false }),
    })
    assert.deepEqual(result.failures, [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
