import type { Cancellable } from '@haraka/core'

export type SqlValue = string | number | null
export type SqlRow = Readonly<Record<string, unknown>>

/**
 * The few things the SQL directory needs from a database. Statements use `$1`-style placeholders; the SQLite adapter
 * rewrites them to `?1`. Drivers map unique and foreign-key violations to `DirectoryError` codes.
 */
export interface SqlDb {
  readonly dialect: 'sqlite' | 'postgres'
  all(sql: string, params?: readonly SqlValue[], signal?: Cancellable): Promise<readonly SqlRow[]>
  /** Returns the number of rows changed. */
  run(sql: string, params?: readonly SqlValue[], signal?: Cancellable): Promise<number>
  /** Runs `fn` in one transaction; statements outside it wait until it ends. */
  transaction<T>(fn: (tx: SqlDb) => Promise<T>, signal?: Cancellable): Promise<T>
  close(): Promise<void>
}
