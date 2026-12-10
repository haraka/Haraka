import type pg from 'pg'

/**
 * Item states. A `waiting` item is not due yet; it is promoted to `ready` once `next_at` passes. A leased item stays
 * `ready`: its lease is a row in `leases`, so taking and dropping a lease never rewrites the item row.
 */
export const READY = 0
export const WAITING = 1
export const QUARANTINED = 3

/**
 * The queue tables, by version; a released version's DDL is frozen and an upgrade adds a migration.
 *
 * The SQL also runs on YugabyteDB, so: no extensions, no advisory locks, Read Committed with `FOR UPDATE SKIP LOCKED`,
 * and every index a query walks in order names `ASC`/`DESC` on its first column, which makes YugabyteDB shard it by
 * range (it hashes an unordered first column, and a hashed index cannot serve `ORDER BY` or `>`). Postgres reads the
 * same DDL as its defaults.
 *
 * Only what the scheduler and the admin API select or sort on is a column; the rest of an item is the JSON in
 * `items.data`. `items` has fillfactor 80 so an update finds room on its page: the attempt bookkeeping of a ready item
 * (`attempts`, `data`) touches no indexed column, so those updates are HOT and write no index entry.
 *
 * `dests` maps a destination key to a small id and is never pruned: a row is a few dozen bytes, and keeping it lets
 * every process cache the mapping without invalidation.
 *
 * `bodies` counts the items that share one body blob (the items an enqueue split per destination), so the blob is
 * deleted with the last of them.
 */
export const SCHEMA_V1 = `
CREATE TABLE dests (
  id bigserial PRIMARY KEY,
  key text NOT NULL UNIQUE,
  class text NOT NULL,
  domain text NOT NULL,
  data text NOT NULL
);
CREATE INDEX dests_domain ON dests (domain ASC, class);
CREATE TABLE suspended (
  class text NOT NULL,
  domain text NOT NULL,
  until bigint,
  PRIMARY KEY (class, domain)
);
CREATE TABLE meta (
  key text PRIMARY KEY,
  value bigint NOT NULL
);
CREATE TABLE bodies (
  id text PRIMARY KEY,
  refs integer NOT NULL
);
CREATE TABLE items (
  id text PRIMARY KEY,
  dest_id bigint NOT NULL REFERENCES dests (id),
  state smallint NOT NULL,
  next_at bigint NOT NULL,
  priority integer NOT NULL,
  queued_at bigint NOT NULL,
  attempts integer NOT NULL,
  tenant text,
  size bigint NOT NULL,
  body text NOT NULL,
  data text NOT NULL
) WITH (fillfactor = 80);
CREATE INDEX items_claim ON items (dest_id ASC, priority DESC, queued_at, id) WHERE state = ${READY};
CREATE INDEX items_waiting ON items (dest_id ASC, next_at) WHERE state = ${WAITING};
CREATE INDEX items_due ON items (next_at ASC) WHERE state = ${WAITING};
CREATE INDEX items_age ON items (queued_at ASC, id);
CREATE INDEX items_dest ON items (dest_id ASC, queued_at, id);
CREATE INDEX items_tenant ON items (tenant ASC, queued_at, id) WHERE tenant IS NOT NULL;
CREATE TABLE leases (
  item_id text PRIMARY KEY REFERENCES items (id) ON DELETE CASCADE,
  token text NOT NULL,
  expires_at bigint NOT NULL,
  holder text NOT NULL
);
CREATE INDEX leases_expiry ON leases (expires_at ASC);
`

/**
 * Campaigns and egress pools: a destination's `campaign` and `pool` are columns of its `dests` row for the admin
 * filters, and `suspended_groups` holds the suspensions of a campaign or a pool (`suspendKey`), with the campaign or
 * pool to find the rows a resume wakes.
 */
export const SCHEMA_V2 = `
ALTER TABLE dests ADD COLUMN campaign text;
ALTER TABLE dests ADD COLUMN pool text;
CREATE INDEX dests_campaign ON dests (campaign ASC) WHERE campaign IS NOT NULL;
CREATE INDEX dests_pool ON dests (pool ASC) WHERE pool IS NOT NULL;
CREATE TABLE suspended_groups (
  key text PRIMARY KEY,
  campaign text,
  pool text,
  until bigint
);
`

/**
 * `enqueueMany` writes the bodies of its batch into one blob: `body_at` is where an item's body starts in it, past the
 * nonce. `bodies.refs` counts the batch's items, so the blob goes with the last of them.
 */
export const SCHEMA_V3 = `
ALTER TABLE items ADD COLUMN body_at bigint NOT NULL DEFAULT 0;
`

/**
 * A body goes when no item uses it (`items_body` finds that), not when a count reaches zero: decrementing one
 * `bodies.refs` row made the items of an `enqueueMany` end one at a time behind its row lock. `refs` keeps the count at
 * enqueue for a process of an earlier version, which only reaches zero when it ended every item itself.
 */
export const SCHEMA_V4 = `
CREATE INDEX items_body ON items (body ASC);
`

export const MIGRATIONS: readonly string[] = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4]
export const SCHEMA_VERSION = MIGRATIONS.length

/** A schema name that needs no quoting: it comes from config. */
export const SAFE_NAME = /^[a-z_][a-z0-9_]{0,62}$/

/**
 * SQLSTATEs of two processes creating the same object at once, and of YugabyteDB's conflicting DDL (40001): the loser
 * runs the migration again.
 */
const RACED = new Set(['23505', '42P06', '42P07', '42710', '40001', '40P01'])
/** YugabyteDB can take seconds to settle a concurrent DDL, so the loser waits a little more each time. */
const MIGRATE_ATTEMPTS = 8

/**
 * Creates `schema` and brings it to SCHEMA_VERSION. The version row is locked while a migration runs, so processes
 * starting together migrate once; when two create the schema itself at once, the loser retries and finds it done.
 */
export async function migrateQueueSchema(client: pg.ClientBase, schema: string): Promise<{ from: number; to: number }> {
  for (let attempt = 0; ; attempt++) {
    try {
      await client.query('BEGIN')
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
      await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.schema_version (version integer NOT NULL)`)
      const got = await client.query<{ version: number }>(`SELECT version FROM ${schema}.schema_version FOR UPDATE`)
      const from = got.rows[0]?.version ?? 0
      if (from > SCHEMA_VERSION)
        throw new Error(`queue schema ${schema} is at version ${from}, newer than ${SCHEMA_VERSION}`)
      await client.query(`SET LOCAL search_path = ${schema}`)
      for (let v = from; v < SCHEMA_VERSION; v++) await client.query(MIGRATIONS[v] as string)
      if (from === 0) await client.query(`INSERT INTO ${schema}.schema_version VALUES ($1)`, [SCHEMA_VERSION])
      else if (from < SCHEMA_VERSION)
        await client.query(`UPDATE ${schema}.schema_version SET version = $1`, [SCHEMA_VERSION])
      await client.query('COMMIT')
      return { from, to: Math.max(from, SCHEMA_VERSION) }
    } catch (err) {
      await client.query('ROLLBACK')
      if (attempt >= MIGRATE_ATTEMPTS || !RACED.has(String((err as { code?: unknown }).code))) throw err
      await new Promise((r) => setTimeout(r, 50 * 2 ** attempt * Math.random()))
    }
  }
}
