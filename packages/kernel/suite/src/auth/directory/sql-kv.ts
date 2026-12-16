import { type Cancellable, type KeyValueStore, type KvWrite, kvTtl } from 'haraka/core'
import type { SqlDb } from './sql-db.ts'

const SWEEP_EVERY_WRITES = 500

/**
 * KeyValueStore on the directory database's `kv` table: web sessions and ban counters persist on a single node
 * without Redis. It never evicts, so `keep` changes nothing here. Expired rows are invisible at once and deleted every few hundred writes. Another package's database
 * passes its own `table` (same columns as `kv`); it is a constant of the caller, never input.
 */
export class SqlKeyValueStore implements KeyValueStore {
  readonly #db: SqlDb
  readonly #now: () => number
  readonly #table: string
  #writes = 0

  constructor(db: SqlDb, now: () => number = Date.now, table = 'kv') {
    this.#db = db
    this.#now = now
    this.#table = table
  }

  #expires(write: KvWrite | undefined): number | null {
    const ttlSeconds = kvTtl(write)
    return ttlSeconds === undefined ? null : this.#now() + ttlSeconds * 1000
  }

  async #wrote(signal?: Cancellable): Promise<void> {
    if (++this.#writes % SWEEP_EVERY_WRITES === 0) await this.sweep(signal)
  }

  async sweep(signal?: Cancellable): Promise<number> {
    return this.#db.run(
      `DELETE FROM ${this.#table} WHERE expires_at IS NOT NULL AND expires_at <= $1`,
      [this.#now()],
      signal,
    )
  }

  async get(key: string, signal?: Cancellable): Promise<string | null> {
    // expiry is checked here, not in SQL: a clock parameter would make every read a new SQLite read-cache entry
    const [row] = await this.#db.all(`SELECT value, expires_at FROM ${this.#table} WHERE key = $1`, [key], signal)
    if (!row || (row.expires_at !== null && Number(row.expires_at) <= this.#now())) return null
    return String(row.value)
  }

  async set(key: string, value: string, write?: KvWrite, signal?: Cancellable): Promise<void> {
    await this.#db.run(
      `INSERT INTO ${this.#table} (key, value, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      [key, value, this.#expires(write)],
      signal,
    )
    await this.#wrote(signal)
  }

  /**
   * One upsert, so concurrent increments from several nodes never lose a count. The TTL is set when the key is
   * created (or had expired), as Redis INCR + EXPIRE NX does.
   */
  async incr(key: string, by = 1, write?: KvWrite, signal?: Cancellable): Promise<number> {
    const now = this.#now()
    const t = this.#table
    const rows = await this.#db.all(
      `INSERT INTO ${t} (key, value, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET
         value = CASE WHEN ${t}.expires_at IS NOT NULL AND ${t}.expires_at <= $4 THEN excluded.value
                 ELSE CAST(CAST(${t}.value AS BIGINT) + CAST($5 AS BIGINT) AS TEXT) END,
         expires_at = CASE WHEN ${t}.expires_at IS NOT NULL AND ${t}.expires_at <= $4 THEN excluded.expires_at
                      ELSE ${t}.expires_at END
       RETURNING value`,
      [key, String(by), this.#expires(write), now, by],
      signal,
    )
    await this.#wrote(signal)
    return Number(rows[0]?.value)
  }

  async delete(key: string, signal?: Cancellable): Promise<boolean> {
    const n = await this.#db.run(
      `DELETE FROM ${this.#table} WHERE key = $1 AND (expires_at IS NULL OR expires_at > $2)`,
      [key, this.#now()],
      signal,
    )
    return n > 0
  }
}
