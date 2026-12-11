import {
  alreadyFired,
  fireOverride,
  forgotten,
  overrideId,
  type ShapingEvent,
  type ShapingOverride,
  type WarmupRequest,
  warmupGrant,
  warmupPeriods,
} from '@haraka/outbound'
import pg from 'pg'
import {
  type ClusterShapingOptions,
  ClusterShapingBackend,
  type ShapingStore,
  WARMUP_SKEW_MS,
} from '@haraka/shaping-cluster'

export interface PostgresShapingOptions extends ClusterShapingOptions {
  /** `postgres://user:pass@host:port/db`; or give `pool.connectionString`. */
  readonly url?: string
  /** Passed to `pg.Pool`; `types` and `options` are the backend's. */
  readonly pool?: pg.PoolConfig
  /** The schema of its two tables (default `haraka_shaping`): lower case, no quoting needed. */
  readonly schema?: string
}

const SAFE_NAME = /^[a-z_][a-z0-9_]{0,62}$/
/** SQLSTATEs of two hosts creating the same object at once, and of YugabyteDB's conflicting DDL (40001). */
const RACED = new Set(['23505', '42P06', '42P07', '42710', '40001', '40P01'])
/** For pg 'error' events of idle clients: the next query reconnects, and fails itself if it cannot. */
const ignore = () => {}
const INT8 = 20
/** Matches older than this are deleted whatever their rule's window: no shipped or sane window is longer. */
const MAX_WINDOW_MS = 86_400_000
const HOUR = 3_600_000
const DAY = 86_400_000
const types: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: string) =>
    oid === INT8 ? Number : pg.types.getTypeParser(oid, format as 'text')) as pg.CustomTypesConfig['getTypeParser'],
}

/**
 * `hits` holds one row per reported match, `counting` one row per key whose matches are being counted (its row lock
 * serialises the reports of that key), `overrides` one row per override id (kept one duration past its end, for
 * escalation), `warmup` a source's sends per UTC hour (`h<n>`) and day (`d<n>`). All stay small: matches leave once
 * their window passes or their rule fires, warm-up counts `WARMUP_SKEW_MS` after their period ends.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS hits (
  key text NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS hits_key ON hits (key ASC, at);
CREATE INDEX IF NOT EXISTS hits_at ON hits (at ASC);
CREATE TABLE IF NOT EXISTS counting (
  key text PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS overrides (
  id text PRIMARY KEY,
  data text NOT NULL,
  expires_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS warmup (
  source text NOT NULL,
  period text NOT NULL,
  sent integer NOT NULL,
  ends_at bigint NOT NULL,
  PRIMARY KEY (source, period)
);
`

/** Postgres or YugabyteDB: `hits` and `overrides` tables in one schema. */
class PostgresShapingStore implements ShapingStore {
  readonly #pool: pg.Pool
  readonly #schema: string
  #made: Promise<void> | undefined

  constructor(options: PostgresShapingOptions, schema: string) {
    this.#schema = schema
    this.#pool = new pg.Pool({
      max: 2,
      connectionString: options.url,
      ...options.pool,
      types,
      options: `-c search_path=${schema}`,
    })
    this.#pool.on('error', ignore)
  }

  /** Creates the tables once; after a failure (database away) the next call tries again. */
  #tables(): Promise<void> {
    this.#made ??= (async () => {
      const client = await this.#pool.connect()
      try {
        // hosts starting together race to create the same objects; IF NOT EXISTS does not cover that, so the loser
        // runs again and finds them made
        for (let attempt = 0; ; attempt++) {
          try {
            await client.query(`CREATE SCHEMA IF NOT EXISTS ${this.#schema}`)
            await client.query(SCHEMA)
            return
          } catch (err) {
            if (attempt >= 3 || !RACED.has(String((err as { code?: unknown }).code))) throw err
          }
        }
      } finally {
        client.release()
      }
    })().catch((err: unknown) => {
      this.#made = undefined
      throw err
    })
    return this.#made
  }

  async report(e: ShapingEvent, now: number): Promise<boolean> {
    await this.#tables()
    const key = overrideId(e)
    const held = async (q: pg.Pool | pg.PoolClient, lock = '') => {
      const { rows } = await q.query<{ data: string }>(`SELECT data FROM overrides WHERE id = $1${lock}`, [key])
      return rows[0] ? (JSON.parse(rows[0].data) as ShapingOverride) : undefined
    }
    if (alreadyFired(e, await held(this.#pool), now)) return false
    const client = await this.#pool.connect()
    let fired = false
    try {
      await client.query('BEGIN')
      // without the lock two reports at once each count only their own match and the committed ones, and a rule
      // whose matches all arrive together never fires; YugabyteDB has no advisory locks, so a row is the lock
      await client.query('INSERT INTO counting (key) VALUES ($1) ON CONFLICT (key) DO UPDATE SET key = EXCLUDED.key', [
        key,
      ])
      await client.query('DELETE FROM hits WHERE key = $1 AND at <= $2', [key, now - e.windowMs])
      await client.query('INSERT INTO hits (key, at) VALUES ($1, $2)', [key, now])
      // a report delayed past a later one (load, another host) must not count that later match as inside its window
      const { rows } = await client.query<{ n: number }>('SELECT count(*) AS n FROM hits WHERE key = $1 AND at <= $2', [
        key,
        now,
      ])
      if (Number(rows[0]?.n) >= e.threshold) {
        await client.query('DELETE FROM hits WHERE key = $1', [key])
        // the row lock serialises two hosts firing the same rule: the second sees the first's override
        const before = await held(client, ' FOR UPDATE')
        if (!alreadyFired(e, before, now)) {
          const o = fireOverride(e, before, now)
          await client.query(
            `INSERT INTO overrides (id, data, expires_at) VALUES ($1, $2, $3)
             ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`,
            [o.id, JSON.stringify(o), o.expiresAt],
          )
          fired = true
        }
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK').catch(ignore)
      throw err
    } finally {
      client.release()
    }
    return fired
  }

  async set(o: ShapingOverride): Promise<void> {
    await this.#tables()
    await this.#pool.query(
      `INSERT INTO overrides (id, data, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`,
      [o.id, JSON.stringify(o), o.expiresAt],
    )
  }

  async clear(id: string): Promise<ShapingOverride | null> {
    await this.#tables()
    await this.#pool.query('DELETE FROM hits WHERE key = $1', [id])
    const { rows } = await this.#pool.query<{ data: string }>('DELETE FROM overrides WHERE id = $1 RETURNING data', [
      id,
    ])
    return rows[0] ? (JSON.parse(rows[0].data) as ShapingOverride) : null
  }

  async warmup(request: WarmupRequest, now: number): Promise<{ hour: number; day: number }> {
    await this.#tables()
    const { hour, day } = warmupPeriods(now)
    const client = await this.#pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO warmup (source, period, sent, ends_at) VALUES ($1, $2, 0, $3), ($1, $4, 0, $5)
         ON CONFLICT (source, period) DO NOTHING`,
        [request.source, `h${hour}`, (hour + 1) * HOUR, `d${day}`, (day + 1) * DAY],
      )
      // the row locks serialise hosts asking for the same source, so their grants add up to no more than the caps
      const { rows } = await client.query<{ period: string; sent: number }>(
        'SELECT period, sent FROM warmup WHERE source = $1 AND period IN ($2, $3) ORDER BY period FOR UPDATE',
        [request.source, `h${hour}`, `d${day}`],
      )
      const sent = (p: string) => (rows.find((r) => r.period === p) as { sent: number }).sent
      const before = { hour: sent(`h${hour}`), day: sent(`d${day}`) }
      const { granted } = warmupGrant(request, before, now)
      if (granted > 0)
        await client.query('UPDATE warmup SET sent = sent + $1 WHERE source = $2 AND period IN ($3, $4)', [
          granted,
          request.source,
          `h${hour}`,
          `d${day}`,
        ])
      await client.query('COMMIT')
      return before
    } catch (err) {
      await client.query('ROLLBACK').catch(ignore)
      throw err
    } finally {
      client.release()
    }
  }

  /** Also deletes matches older than any window and warm-up counts `WARMUP_SKEW_MS` past their period. */
  async poll(now: number): Promise<ShapingOverride[]> {
    await this.#tables()
    const { rows } = await this.#pool.query<{ data: string }>('SELECT data FROM overrides')
    const all = rows.map((r) => JSON.parse(r.data) as ShapingOverride)
    for (const o of all.filter((x) => forgotten(x, now)))
      await this.#pool.query('DELETE FROM overrides WHERE id = $1 AND expires_at = $2', [o.id, o.expiresAt])
    await this.#pool.query('DELETE FROM hits WHERE at < $1', [now - MAX_WINDOW_MS])
    await this.#pool.query('DELETE FROM counting c WHERE NOT EXISTS (SELECT 1 FROM hits h WHERE h.key = c.key)')
    await this.#pool.query('DELETE FROM warmup WHERE ends_at <= $1', [now - WARMUP_SKEW_MS])
    return all
  }

  end(): Promise<void> {
    return this.#pool.end()
  }
}

/**
 * The cluster backend on Postgres or YugabyteDB. Polling needs no `LISTEN`/`NOTIFY` (one lock for every notifying
 * commit, and missing from YugabyteDB).
 */
export class PostgresShapingBackend extends ClusterShapingBackend {
  constructor(options: PostgresShapingOptions) {
    const schema = options.schema ?? 'haraka_shaping'
    if (!SAFE_NAME.test(schema)) throw new Error(`shaping schema name ${schema} is not [a-z_0-9]`)
    super(new PostgresShapingStore(options, schema), options)
  }
}

export function createPostgresShapingBackend(options: PostgresShapingOptions): PostgresShapingBackend {
  return new PostgresShapingBackend(options)
}
