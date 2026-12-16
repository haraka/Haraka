import { HarakaError, type Cancellable, type Clock, type KeyValueStore, type KvWrite } from '#core'
import { systemClock } from './clock.ts'

export interface MemoryKv extends KeyValueStore {
  /** Stops the sweep timer. */
  close(): void
}

interface Entry {
  value: string
  expires: number | undefined
}

export const DEFAULT_MAX_KV_ENTRIES = 100_000
export const DEFAULT_MAX_KEPT_ENTRIES = 200_000

/**
 * A KeyValueStore for one process. Expired keys read as absent (lazy expiry); an unref'd timer removes them every
 * `sweepMs` so keys nobody reads again do not accumulate. TTLs follow the clock's wall time, like Redis.
 *
 * Two bounded sets: past `maxEntries` the oldest plain keys are evicted; kept keys (`keep`) are never evicted, and past
 * `maxKept` a new one is refused with `KV_FULL`, so a flood of counters cannot erase a ban or a revocation.
 */
export function createMemoryKv(
  clock: Clock = systemClock,
  sweepMs = 60_000,
  maxEntries = DEFAULT_MAX_KV_ENTRIES,
  maxKept = DEFAULT_MAX_KEPT_ENTRIES,
): MemoryKv {
  const plain = new Map<string, Entry>()
  const kept = new Map<string, Entry>()
  // Eviction order of plain keys. Taking the oldest from the Map itself skips every deleted slot at its front, which
  // under a flood is about `maxEntries` of them per write. An entry overwritten or deleted since stays as a stale item.
  let order: { readonly key: string; readonly entry: Entry }[] = []
  let head = 0
  const evictOldest = () => {
    const { key, entry } = order[head++] as { key: string; entry: Entry }
    if (plain.get(key) === entry) plain.delete(key)
    if (head > 1024 && head * 2 > order.length) {
      order = order.slice(head)
      head = 0
    }
  }
  const put = (key: string, entry: Entry, keep: boolean) => {
    if (keep) {
      plain.delete(key)
      if (!kept.has(key) && kept.size >= maxKept) for (const k of kept.keys()) live(k)
      if (!kept.has(key) && kept.size >= maxKept)
        throw new HarakaError('KV_FULL', `kv: ${maxKept} kept keys; ${key} refused`)
      kept.set(key, entry)
      return
    }
    kept.delete(key)
    plain.delete(key)
    while (plain.size >= maxEntries) evictOldest()
    if (order.length - head > 2 * maxEntries) {
      order = order.filter((o, i) => i >= head && plain.get(o.key) === o.entry)
      head = 0
    }
    plain.set(key, entry)
    order.push({ key, entry })
  }
  const expiry = (write: KvWrite | undefined) => {
    const ttl = typeof write === 'number' ? write : write?.ttl
    return ttl === undefined ? undefined : clock.now() + ttl * 1000
  }
  const keeps = (write: KvWrite | undefined) => typeof write === 'object' && write.keep === true
  const live = (key: string): Entry | undefined => {
    const entry = kept.get(key) ?? plain.get(key)
    if (entry?.expires !== undefined && entry.expires <= clock.now()) {
      kept.delete(key)
      plain.delete(key)
      return undefined
    }
    return entry
  }
  const sweep = setInterval(() => {
    for (const key of [...kept.keys(), ...plain.keys()]) live(key)
  }, sweepMs)
  sweep.unref()

  return {
    async get(key: string, signal?: Cancellable) {
      signal?.throwIfAborted()
      return live(key)?.value ?? null
    },
    async set(key: string, value: string, write?: KvWrite, signal?: Cancellable) {
      signal?.throwIfAborted()
      put(key, { value, expires: expiry(write) }, keeps(write))
    },
    async incr(key: string, by = 1, write?: KvWrite, signal?: Cancellable) {
      signal?.throwIfAborted()
      const entry = live(key)
      if (entry === undefined) {
        put(key, { value: String(by), expires: expiry(write) }, keeps(write))
        return by
      }
      const current = Number(entry.value)
      if (!Number.isSafeInteger(current)) throw new HarakaError('KV_COMMAND', `kv: ${key} is not an integer`)
      entry.value = String(current + by)
      return current + by
    },
    async delete(key: string, signal?: Cancellable) {
      signal?.throwIfAborted()
      return live(key) !== undefined && (kept.delete(key) || plain.delete(key))
    },
    close() {
      clearInterval(sweep)
    },
  }
}
