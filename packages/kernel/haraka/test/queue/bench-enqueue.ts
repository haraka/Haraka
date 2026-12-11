import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { request } from '../../../../../conformance/server/queue/kit.ts'
import { createFsQueueStore } from '../../src/queue/index.ts'

/**
 * Enqueue throughput of the FS store: `node packages/kernel/haraka/test/queue/bench-enqueue.ts [count] [concurrency...]`.
 * One recipient, a 2 KB message, fsync on (and off for comparison).
 */
export async function benchEnqueue(count: number, concurrency: number, fsync: boolean, dir?: string) {
  const root = dir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-bench-')))
  const store = createFsQueueStore({ dir: root, fsync, watch: false, rescanMs: 0 })
  await store.opened
  const body = `Subject: bench\r\n\r\n${'x'.repeat(2048 - 19)}\r\n`
  let next = 0
  const start = performance.now()
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next++ < count) await store.enqueue(request({ rcpts: ['a@x.example'], body }))
    }),
  )
  const ms = performance.now() - start
  await store.close()
  if (!dir) await fs.rm(root, { recursive: true, force: true })
  return { count, concurrency, fsync, ms: Math.round(ms), perSecond: Math.round((count / ms) * 1000) }
}

if (import.meta.main) {
  const count = Number(process.argv[2] ?? 2000)
  const levels = process.argv.slice(3).map(Number)
  for (const c of levels.length ? levels : [1, 8, 32]) {
    for (const fsync of [true, false]) process.stdout.write(`${JSON.stringify(await benchEnqueue(count, c, fsync))}\n`)
  }
}
