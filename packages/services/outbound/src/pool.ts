import type { SmtpClient } from './client.ts'

export interface PoolOptions {
  /** Transactions per connection before it is closed (RSET reuse, 06 M8). */
  readonly maxMessages: number
  /** Idle time before a parked connection is closed with QUIT. */
  readonly idleMs: number
  /** Parked connections per key. */
  readonly maxIdlePerKey: number
}

interface Parked {
  readonly client: SmtpClient
  readonly timer: NodeJS.Timeout
}

/**
 * Idle connections by key (address, port, server name, source address, mode, AUTH user), so a later message to the
 * same host reuses one. A connection is checked out by one attempt at a time and checked with RSET before reuse; the
 * scheduler's per-destination limit bounds how many exist.
 */
export class ConnectionPool {
  readonly #opts: PoolOptions
  readonly #idle = new Map<string, Parked[]>()
  #closed = false
  reused = 0

  constructor(opts: PoolOptions) {
    this.#opts = opts
  }

  #pop(key: string): SmtpClient | null {
    const list = this.#idle.get(key)
    const parked = list?.pop()
    if (!parked) return null
    clearTimeout(parked.timer)
    if (list?.length === 0) this.#idle.delete(key)
    return parked.client
  }

  /** A parked connection for `key` that answered RSET, or null. */
  async take(key: string): Promise<SmtpClient | null> {
    for (let client = this.#pop(key); client; client = this.#pop(key)) {
      if (await client.reset()) {
        this.reused++
        return client
      }
      client.close('RSET failed')
    }
    return null
  }

  /**
   * Parks a connection after a transaction; closes it when spent or over the idle limit. `maxMessages` replaces the
   * pool's own limit for this connection (a site's `max_deliveries_per_connection`).
   */
  give(key: string, client: SmtpClient, maxMessages = this.#opts.maxMessages): void {
    if (client.closed) return
    const list = this.#idle.get(key) ?? []
    if (this.#closed || client.messages >= maxMessages || list.length >= this.#opts.maxIdlePerKey) {
      void client.quit()
      return
    }
    const timer = setTimeout(() => this.#expire(key, client), this.#opts.idleMs)
    timer.unref()
    list.push({ client, timer })
    this.#idle.set(key, list)
  }

  #expire(key: string, client: SmtpClient): void {
    const list = this.#idle.get(key) as Parked[]
    list.splice(
      list.findIndex((p) => p.client === client),
      1,
    )
    if (list.length === 0) this.#idle.delete(key)
    void client.quit()
  }

  get idle(): number {
    let n = 0
    for (const list of this.#idle.values()) n += list.length
    return n
  }

  async close(): Promise<void> {
    this.#closed = true
    const all = [...this.#idle.values()].flat()
    this.#idle.clear()
    for (const p of all) clearTimeout(p.timer)
    await Promise.all(all.map((p) => p.client.quit()))
  }
}
