import { setTimeout as sleep } from 'node:timers/promises'
import type { Cancellable, KeyValueStore } from 'haraka/core'

/**
 * Runs `fn` holding `key`, a lock every worker sharing the KV sees: an index read, changed and written back by two at
 * once would lose one's change. Kept, so a flood of other keys cannot evict a held lock; it frees itself after
 * `seconds` should its holder die.
 */
export async function kvLocked<T>(
  kv: KeyValueStore,
  key: string,
  seconds: number,
  fn: () => Promise<T>,
  signal?: Cancellable,
): Promise<T> {
  while ((await kv.incr(key, 1, { ttl: seconds, keep: true }, signal)) !== 1) await sleep(10)
  try {
    return await fn()
  } finally {
    await kv.delete(key, signal)
  }
}
