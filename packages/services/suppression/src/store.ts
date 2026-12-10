import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  HarakaError,
  retryBusy,
  type SuppressionEntry,
  type SuppressionInput,
  type SuppressionPage,
  type SuppressionQuery,
  type SuppressionReason,
  type TenantId,
} from '@haraka/core'
import pg from 'pg'

export const REASONS: readonly SuppressionReason[] = ['bounce', 'complaint', 'unsubscribe', 'manual']

/** The address or domain `raw` names, lower-cased; null when it is neither. */
export function parseTarget(raw: string): string | null {
  const t = raw
    .trim()
    .replace(/^<(.*)>$/, '$1')
    .toLowerCase()
  if (t.length === 0 || t.length > 320 || /[\s\p{Cc}<>,;"]/u.test(t)) return null
  const at = t.lastIndexOf('@')
  const domain = t.slice(at + 1)
  if (domain.length === 0 || domain.length > 253 || !domain.includes('.') || /^\.|\.$|\.\./.test(domain)) return null
  return at === -1 || at > 0 ? t : null
}

const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1)

/**
 * The SQL both drivers run. Every statement is portable between SQLite and Postgres (`ON CONFLICT`, `RETURNING`);
 * `?` placeholders become `$n` for Postgres. Times are epoch ms; `tenant` is '' for the install's own list.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS suppression (
  tenant TEXT NOT NULL,
  target TEXT NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL,
  created BIGINT NOT NULL,
  expires BIGINT,
  PRIMARY KEY (tenant, target)
);
CREATE INDEX IF NOT EXISTS suppression_expires ON suppression (expires) WHERE expires IS NOT NULL;
CREATE TABLE IF NOT EXISTS suppression_bounces (
  tenant TEXT NOT NULL,
  address TEXT NOT NULL,
  count INTEGER NOT NULL,
  first BIGINT NOT NULL,
  PRIMARY KEY (tenant, address)
);
CREATE TABLE IF NOT EXISTS suppression_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

type Row = Record<string, unknown>

/** One SQL statement with `?` placeholders, resolving to its rows (`RETURNING` rows for a write). */
export interface Db {
  query(sql: string, params?: readonly (string | number | null)[]): Promise<Row[]>
  close(): Promise<void>
}

/** SQLite with the queue's settings: WAL, so the workers of `smtp.ini nodes` share the file. */
export function sqliteDb(file: string): Db {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout = 5000')
  // workers open the file together; the WAL switch and the schema meet SQLITE_BUSY however long busy_timeout is
  retryBusy(() => db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL'))
  retryBusy(() => db.exec(SCHEMA))
  return {
    query: async (sql, params = []) => db.prepare(sql).all(...(params as SQLInputValue[])) as Row[],
    close: async () => db.close(),
  }
}

const SAFE_NAME = /^[a-z_][a-z0-9_]{0,62}$/
/** SQLSTATEs of two processes creating the same object at once: the loser runs the DDL again. */
const RACED = new Set(['23505', '42P06', '42P07', '42710', '40001'])

/** Postgres in its own schema; BIGINT columns come back as numbers. */
export async function postgresDb(url: string, schema: string): Promise<Db> {
  if (!SAFE_NAME.test(schema)) throw new HarakaError('CONFIG_INVALID', `suppression schema ${schema} is not [a-z_0-9]`)
  const pool = new pg.Pool({ connectionString: url, max: 4, options: `-c search_path=${schema}` })
  // an idle client whose server went away emits 'error'; the next query reconnects and its caller sees the error
  pool.on('error', () => {})
  for (let attempt = 0; ; attempt++) {
    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
      await pool.query(SCHEMA)
      break
    } catch (err) {
      if (attempt >= 5 || !RACED.has(String((err as { code?: unknown }).code))) {
        await pool.end()
        throw err
      }
    }
  }
  return {
    async query(sql, params = []) {
      let n = 0
      const text = sql.replace(/\?/g, () => `$${++n}`)
      return (await pool.query(text, params as unknown[])).rows as Row[]
    },
    close: () => pool.end(),
  }
}

const tenantKey = (t: TenantId | null) => t ?? ''
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))

const entryOf = (r: Row): SuppressionEntry => ({
  tenant: r.tenant === '' ? null : (r.tenant as TenantId),
  target: r.target as string,
  reason: r.reason as SuppressionReason,
  source: r.source as string,
  created: Number(r.created),
  expires: num(r.expires),
})

const COLUMNS = 'tenant, target, reason, source, created, expires'
/** Targets one `check` statement looks up; a longer list is split. */
const CHECK_CHUNK = 200
export const MAX_PAGE = 1000

/** The suppression list and the hard-bounce counters in SQLite or Postgres. */
export class SuppressionStore {
  readonly #db: Db

  constructor(db: Db) {
    this.#db = db
  }

  async check(
    tenant: TenantId | null,
    addresses: readonly string[],
    now: number,
  ): Promise<(SuppressionEntry | null)[]> {
    const wanted = addresses.map((a) => a.toLowerCase())
    const targets = [...new Set(wanted.flatMap((a) => [a, domainOf(a)]))]
    const found = new Map<string, SuppressionEntry>()
    for (let i = 0; i < targets.length; i += CHECK_CHUNK) {
      const chunk = targets.slice(i, i + CHECK_CHUNK)
      const rows = await this.#db.query(
        `SELECT ${COLUMNS} FROM suppression WHERE tenant = ? AND target IN (${chunk.map(() => '?').join(', ')})
         AND (expires IS NULL OR expires > ?)`,
        [tenantKey(tenant), ...chunk, now],
      )
      for (const r of rows) found.set(r.target as string, entryOf(r))
    }
    return wanted.map((a) => found.get(a) ?? found.get(domainOf(a)) ?? null)
  }

  /** Adds or replaces the entry; `input.target` must already be a `parseTarget` result. */
  async add(input: SuppressionInput, now: number): Promise<SuppressionEntry> {
    const [row] = await this.#db.query(
      `INSERT INTO suppression (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant, target) DO UPDATE SET reason = excluded.reason, source = excluded.source,
         created = excluded.created, expires = excluded.expires
       RETURNING ${COLUMNS}`,
      [tenantKey(input.tenant), input.target, input.reason, input.source, now, input.expires ?? null],
    )
    return entryOf(row as Row)
  }

  async remove(tenant: TenantId | null, target: string): Promise<boolean> {
    const rows = await this.#db.query('DELETE FROM suppression WHERE tenant = ? AND target = ? RETURNING target', [
      tenantKey(tenant),
      target,
    ])
    return rows.length > 0
  }

  /** In target order; expired entries are left out. */
  async list(q: SuppressionQuery, now: number): Promise<SuppressionPage> {
    const limit = Math.max(1, Math.min(q.limit ?? 100, MAX_PAGE))
    const where = ['tenant = ?', '(expires IS NULL OR expires > ?)']
    const params: (string | number)[] = [tenantKey(q.tenant), now]
    if (q.reason !== undefined) {
      where.push('reason = ?')
      params.push(q.reason)
    }
    if (q.search) {
      where.push("target LIKE ? ESCAPE '\\'")
      params.push(`%${q.search.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`)
    }
    if (q.after !== undefined) {
      where.push('target > ?')
      params.push(q.after)
    }
    const rows = await this.#db.query(
      `SELECT ${COLUMNS} FROM suppression WHERE ${where.join(' AND ')} ORDER BY target LIMIT ?`,
      [...params, limit + 1],
    )
    const entries = rows.slice(0, limit).map(entryOf)
    return { entries, next: rows.length > limit ? (entries[limit - 1] as SuppressionEntry).target : null }
  }

  /** Counts one hard bounce of `address`; the count restarts once its first bounce is `windowMs` old. */
  async countBounce(tenant: TenantId | null, address: string, now: number, windowMs: number): Promise<number> {
    const stale = now - windowMs
    const [row] = await this.#db.query(
      `INSERT INTO suppression_bounces (tenant, address, count, first) VALUES (?, ?, 1, ?)
       ON CONFLICT (tenant, address) DO UPDATE SET
         count = CASE WHEN suppression_bounces.first <= ? THEN 1 ELSE suppression_bounces.count + 1 END,
         first = CASE WHEN suppression_bounces.first <= ? THEN excluded.first ELSE suppression_bounces.first END
       RETURNING count`,
      [tenantKey(tenant), address.toLowerCase(), now, stale, stale],
    )
    return Number((row as Row).count)
  }

  async clearBounces(tenant: TenantId | null, address: string): Promise<void> {
    await this.#db.query('DELETE FROM suppression_bounces WHERE tenant = ? AND address = ?', [
      tenantKey(tenant),
      address.toLowerCase(),
    ])
  }

  /** Deletes expired entries and bounce counts older than `windowMs`. */
  async purge(now: number, windowMs: number): Promise<void> {
    await this.#db.query('DELETE FROM suppression WHERE expires IS NOT NULL AND expires <= ?', [now])
    await this.#db.query('DELETE FROM suppression_bounces WHERE first <= ?', [now - windowMs])
  }

  /** A value kept in the database: the first caller's `make()` wins, so every process gets the same one. */
  async meta(key: string, make: () => string): Promise<string> {
    await this.#db.query('INSERT INTO suppression_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [
      key,
      make(),
    ])
    const [row] = await this.#db.query('SELECT value FROM suppression_meta WHERE key = ?', [key])
    return (row as Row).value as string
  }

  close(): Promise<void> {
    return this.#db.close()
  }
}
