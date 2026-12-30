/** How long an independent resolver's sighting of a record keeps it from being reported as unseen. */
export const SEEN_WINDOW_MS = 15 * 60_000

const CAPACITY = 5000

export interface Seen {
  /** The resolver that showed it; empty for the server's system resolvers. */
  readonly by: string
  readonly at: number
}

interface Entry extends Seen {
  readonly value: string
}

/**
 * The last time an independent resolver showed each record. A record seen once stays seen for the window, so a later
 * answer from a cache that lags (or a lookup that fails) does not take it back. In process memory, least recently used
 * entries leave first; a record whose expected value changed (a new publish) starts over.
 */
export class SeenMemory {
  readonly #entries = new Map<string, Entry>()
  readonly #capacity: number

  constructor(capacity = CAPACITY) {
    this.#capacity = capacity
  }

  get(domain: string, id: string, value: string, now: number): Seen | undefined {
    const key = `${domain}\0${id}`
    const e = this.#entries.get(key)
    if (!e) return undefined
    if (e.value !== value || now - e.at > SEEN_WINDOW_MS) {
      this.#entries.delete(key)
      return undefined
    }
    this.#entries.delete(key)
    this.#entries.set(key, e)
    return e
  }

  record(domain: string, id: string, value: string, seen: Seen): void {
    const key = `${domain}\0${id}`
    this.#entries.delete(key)
    this.#entries.set(key, { ...seen, value })
    const oldest = this.#entries.keys().next().value
    if (this.#entries.size > this.#capacity && oldest !== undefined) this.#entries.delete(oldest)
  }

  forget(domain: string, id: string): void {
    this.#entries.delete(`${domain}\0${id}`)
  }
}
