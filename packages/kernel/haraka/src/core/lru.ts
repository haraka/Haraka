/**
 * A Map that keeps its `max` most recently used entries: a cache keyed by anything a client controls (a TLS server
 * name, a label value) stays bounded. A miss is never kept, so `set` with null or undefined drops the key and a
 * client cannot fill the cache with names that resolve to nothing.
 */
export class Lru<K, V> {
  readonly #max: number
  readonly #entries = new Map<K, NonNullable<V>>()

  constructor(max: number) {
    this.#max = max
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
    if (this.#entries.size > this.#max) this.#entries.delete(this.#entries.keys().next().value as K)
  }

  delete(key: K): boolean {
    return this.#entries.delete(key)
  }

  clear(): void {
    this.#entries.clear()
  }
}
