import { type Cancellable, HarakaError } from '@haraka/core'
import type pg from 'pg'
import { DirectoryError } from './errors.ts'
import type { SqlDb, SqlRow, SqlValue } from './sql-db.ts'

export interface PostgresDbOptions {
  readonly connectionString: string
  /** Tables live here (created if missing). Default `haraka_directory`. */
  readonly schema?: string
  readonly max?: number
}

const TEMPORARY_CLASSES = ['08', '53', '57']

export function mapPgError(err: unknown): unknown {
  const code = (err as { code?: unknown }).code
  if (err instanceof HarakaError || typeof code !== 'string') return err
  if (code === '23505') return new DirectoryError('DIRECTORY_CONFLICT', 'already exists', { cause: err })
  if (code === '23503') return new DirectoryError('DIRECTORY_INVALID', 'refers to a missing entry', { cause: err })
  const temporary =
    TEMPORARY_CLASSES.includes(code.slice(0, 2)) || code === '40001' || code === '40P01' || code.startsWith('E')
  return new DirectoryError('DIRECTORY_UNAVAILABLE', (err as Error).message, { cause: err, temporary })
}

const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new DirectoryError('DIRECTORY_INVALID', `bad schema name: ${name}`)
  return name
}

/** A `pg.Pool` whose connections use `schema` as their search_path. */
export async function openPostgresDb(options: PostgresDbOptions): Promise<SqlDb> {
  const schema = ident(options.schema ?? 'haraka_directory')
  // pg loads only for a Postgres directory: every process imports @haraka/auth
  const { default: pgLib } = await import('pg')
  const pool = new pgLib.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    options: `-c search_path=${schema}`,
  })
  pool.on('error', () => {})
  const over = (
    q: (sql: string, params: SqlValue[]) => Promise<pg.QueryResult>,
  ): Omit<SqlDb, 'transaction' | 'close'> => ({
    dialect: 'postgres',
    async all(sql, params = [], signal) {
      if (signal?.aborted) throw signal.reason
      try {
        return (await q(sql, [...params])).rows as SqlRow[]
      } catch (err) {
        throw mapPgError(err)
      }
    },
    async run(sql, params = [], signal) {
      if (signal?.aborted) throw signal.reason
      try {
        return (await q(sql, [...params])).rowCount ?? 0
      } catch (err) {
        throw mapPgError(err)
      }
    },
  })
  const base = over((sql, params) => pool.query(sql, params))
  const db: SqlDb = {
    ...base,
    async transaction<T>(fn: (tx: SqlDb) => Promise<T>, signal?: Cancellable): Promise<T> {
      if (signal?.aborted) throw signal.reason
      const client = await pool.connect().catch((err: unknown) => {
        throw mapPgError(err)
      })
      const tx: SqlDb = {
        ...over((sql, params) => client.query(sql, params)),
        transaction: (f) => f(tx),
        close: async () => {},
      }
      try {
        await client.query('BEGIN')
        const value = await fn(tx)
        await client.query('COMMIT')
        return value
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw mapPgError(err)
      } finally {
        client.release()
      }
    },
    close: () => pool.end(),
  }
  await db.run(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
  return db
}
