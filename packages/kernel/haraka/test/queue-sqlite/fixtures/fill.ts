import { request } from '../../../../../../conformance/server/queue/kit.ts'
import { createSqliteQueueStore } from '../../../src/queue-sqlite/index.ts'

/**
 * One process of a multi-process fill: `node fill.ts <dir> <first> <count>` enqueues `count` messages, 64 at a time,
 * with fsync off, as the workers of `smtp.ini nodes` do under bulk injection.
 */
export async function fill(dir: string, first: number, count: number): Promise<void> {
  const store = createSqliteQueueStore({ dir, fsync: false })
  await store.opened
  let next = first
  const end = first + count
  const worker = async () => {
    while (next < end) {
      const n = next++
      await store.enqueue(request({ rcpts: [`u${n}@d${n % 100}.example`] }))
    }
  }
  try {
    await Promise.all(Array.from({ length: 64 }, worker))
  } finally {
    await store.close()
  }
}

if (import.meta.main) {
  const [dir, first, count] = process.argv.slice(2) as [string, string, string]
  await fill(dir, Number(first), Number(count))
}
