/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */

/**
 * A Map that keeps its `max` most recently used entries: a cache keyed by anything a client controls (a TLS server
 * name, a label value) stays bounded. A miss is never kept, so `set` with null or undefined drops the key and a
 * client cannot fill the cache with names that resolve to nothing.
 */
export class Lru<K, V> {
  readonly #max: number
  readonly #evicted: ((value: NonNullable<V>, key: K) => void) | undefined
  readonly #entries = new Map<K, NonNullable<V>>()

  /**
   * `evicted` gets each entry the bound pushes out, to release what it holds (an open file); an entry the caller
   * replaces, deletes or clears is the caller's to release.
   */
  constructor(max: number, evicted?: (value: NonNullable<V>, key: K) => void) {
    this.#max = max
    this.#evicted = evicted
  }

  get size(): number {
    return this.#entries.size
  }

  get(key: K): NonNullable<V> | undefined {
    const value = this.#entries.get(key)
    if (value !== undefined) {
      this.#entries.delete(key)
      this.#entries.set(key, value)
    }
    return value
  }

  set(key: K, value: V): void {
    this.#entries.delete(key)
    if (value === null || value === undefined) return
    this.#entries.set(key, value)
    if (this.#entries.size <= this.#max) return
    const [oldest, dropped] = this.#entries.entries().next().value as [K, NonNullable<V>]
    this.#entries.delete(oldest)
    this.#evicted?.(dropped, oldest)
  }

  delete(key: K): boolean {
    return this.#entries.delete(key)
  }

  clear(): void {
    this.#entries.clear()
  }

  /** Least recently used first. */
  values(): MapIterator<NonNullable<V>> {
    return this.#entries.values()
  }
}
