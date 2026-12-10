/** Item states. A `waiting` item is not due yet; it is promoted to `ready` once `next_at` passes. */
export const READY = 0
export const WAITING = 1
export const LEASED = 2
export const QUARANTINED = 3

/** One counter column of `dests` per item state. */
const COUNTERS = ['n_ready', 'n_waiting', 'n_leased', 'n_quarantined'] as const

const subtract = (row: 'old') =>
  `UPDATE dests SET ${COUNTERS.map((c, s) => `${c} = ${c} - (${row}.state = ${s})`).join(', ')},
    bytes = bytes - ${row}.size,
    wait_next = CASE WHEN ${row}.state = ${WAITING} AND ${row}.next_at <= wait_next
      THEN (SELECT min(next_at) FROM items WHERE dest_id = ${row}.dest_id AND state = ${WAITING}) ELSE wait_next END
  WHERE id = ${row}.dest_id;
  DELETE FROM dests WHERE id = ${row}.dest_id AND n_ready + n_waiting + n_leased + n_quarantined = 0;`

const add = (row: 'new') =>
  `UPDATE dests SET ${COUNTERS.map((c, s) => `${c} = ${c} + (${row}.state = ${s})`).join(', ')},
    bytes = bytes + ${row}.size,
    wait_next = CASE WHEN ${row}.state = ${WAITING} AND (wait_next IS NULL OR ${row}.next_at < wait_next)
      THEN ${row}.next_at ELSE wait_next END
  WHERE id = ${row}.dest_id;`

/**
 * The queue index, by version; a released version's DDL is frozen and an upgrade adds a migration.
 *
 * Only what the scheduler and the admin API select or sort on is a column; the rest of an item is the JSON in
 * `items.data`, and of a destination the JSON in `dests.data`. A new destination field (a recipient lane, an egress
 * pool) is then a column added to `dests` and a part of its `key`, not a rewrite of the items.
 *
 * `dests` holds one row per destination with items, with per-state counters and the earliest waiting `next_at`, kept
 * by triggers: `ready()` and `stats()` read these rows instead of walking a million items, and the triggers keep them
 * right whichever process writes. A row goes with its last item, so the table does not keep every domain ever seen.
 *
 * `bodies` counts the items that share one body blob (the items an enqueue split per destination), so the blob is
 * deleted with the last of them.
 */
export const SCHEMA_V1 = `
CREATE TABLE dests (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  class TEXT NOT NULL,
  domain TEXT NOT NULL,
  data TEXT NOT NULL,
  n_ready INTEGER NOT NULL DEFAULT 0,
  n_waiting INTEGER NOT NULL DEFAULT 0,
  n_leased INTEGER NOT NULL DEFAULT 0,
  n_quarantined INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  wait_next INTEGER
);
CREATE INDEX dests_wait_next ON dests (wait_next) WHERE wait_next IS NOT NULL;
CREATE INDEX dests_domain ON dests (domain, class);
CREATE TABLE suspended (
  class TEXT NOT NULL,
  domain TEXT NOT NULL,
  until INTEGER,
  PRIMARY KEY (class, domain)
) WITHOUT ROWID;
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE bodies (
  id TEXT PRIMARY KEY,
  refs INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE items (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  dest_id INTEGER NOT NULL REFERENCES dests (id),
  state INTEGER NOT NULL,
  next_at INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  queued_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  lease_token TEXT,
  lease_expires INTEGER,
  lease_holder TEXT,
  tenant TEXT,
  size INTEGER NOT NULL,
  body TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX items_lease ON items (dest_id, priority DESC, queued_at, id) WHERE state = ${READY};
CREATE INDEX items_waiting ON items (dest_id, next_at) WHERE state = ${WAITING};
CREATE INDEX items_leased ON items (lease_expires) WHERE state = ${LEASED};
CREATE INDEX items_age ON items (queued_at, id);
CREATE INDEX items_dest ON items (dest_id, queued_at, id);
CREATE INDEX items_tenant ON items (tenant, queued_at, id) WHERE tenant IS NOT NULL;
CREATE TRIGGER items_insert AFTER INSERT ON items BEGIN
  ${add('new')}
END;
CREATE TRIGGER items_delete AFTER DELETE ON items BEGIN
  ${subtract('old')}
  UPDATE bodies SET refs = refs - 1 WHERE id = old.body;
END;
CREATE TRIGGER items_update AFTER UPDATE OF state, next_at, dest_id, size ON items BEGIN
  ${add('new')}
  ${subtract('old')}
END;
`

/**
 * Campaigns and egress pools: a destination's `campaign` and `pool` are columns of its `dests` row for the admin
 * filters, and `suspended_groups` holds the suspensions of a campaign or a pool (`suspendKey`), with the campaign or
 * pool to find the rows a resume wakes.
 */
export const SCHEMA_V2 = `
ALTER TABLE dests ADD COLUMN campaign TEXT;
ALTER TABLE dests ADD COLUMN pool TEXT;
CREATE INDEX dests_campaign ON dests (campaign) WHERE campaign IS NOT NULL;
CREATE INDEX dests_pool ON dests (pool) WHERE pool IS NOT NULL;
CREATE TABLE suspended_groups (
  key TEXT PRIMARY KEY,
  campaign TEXT,
  pool TEXT,
  until INTEGER
) WITHOUT ROWID;
`

/**
 * `enqueueMany` writes the bodies of its batch into one blob: `body_at` is where an item's body starts in it, past the
 * nonce. `bodies.refs` counts the batch's items, so the blob goes with the last of them.
 */
export const SCHEMA_V3 = `
ALTER TABLE items ADD COLUMN body_at INTEGER NOT NULL DEFAULT 0;
`

export const MIGRATIONS: readonly string[] = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3]
export const SCHEMA_VERSION = MIGRATIONS.length
