import { StoreError } from 'haraka-suite/store'
import { type Db, row, transaction } from './sql.ts'

/**
 * The schema, by version. A released version's DDL is frozen: an upgrade appends a migration, and the upgrade kit
 * builds a store from every frozen version (`test/fixtures/schema-v<n>.sql`, 07 §4.4: never strand a store). Tables
 * live in the driver's schema (`search_path`); `aid` is the internal account key.
 */
export const SCHEMA_V1 = `
CREATE TABLE accounts (
  aid bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text COLLATE "C" NOT NULL UNIQUE,
  modseq bigint NOT NULL DEFAULT 0,
  uid_validity bigint NOT NULL DEFAULT 0,
  trimmed_below bigint NOT NULL DEFAULT 1,
  next_mailbox bigint NOT NULL DEFAULT 1,
  storage bigint NOT NULL DEFAULT 0,
  messages bigint NOT NULL DEFAULT 0
);
CREATE TABLE mailboxes (
  aid bigint NOT NULL REFERENCES accounts ON DELETE CASCADE,
  id bigint NOT NULL,
  name text COLLATE "C" NOT NULL,
  special_use text[] NOT NULL,
  uid_validity bigint NOT NULL,
  uid_next bigint NOT NULL,
  highest_modseq bigint NOT NULL,
  modseq bigint NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  PRIMARY KEY (aid, id),
  UNIQUE (aid, name)
);
CREATE TABLE messages (
  aid bigint NOT NULL,
  mailbox bigint NOT NULL,
  uid bigint NOT NULL,
  email_id text COLLATE "C" NOT NULL,
  thread_id text COLLATE "C" NOT NULL,
  blob text COLLATE "C" NOT NULL,
  size bigint NOT NULL,
  internal_date double precision NOT NULL,
  save_date double precision,
  sent_date double precision NOT NULL,
  flags text[] NOT NULL,
  flags_lower text[] NOT NULL,
  modseq bigint NOT NULL,
  index jsonb NOT NULL,
  PRIMARY KEY (aid, mailbox, uid),
  FOREIGN KEY (aid, mailbox) REFERENCES mailboxes ON DELETE CASCADE
);
CREATE INDEX messages_modseq ON messages (aid, mailbox, modseq);
CREATE INDEX messages_email ON messages (aid, email_id);
CREATE INDEX messages_blob ON messages (aid, blob);
CREATE TABLE changes (
  aid bigint NOT NULL REFERENCES accounts ON DELETE CASCADE,
  modseq bigint NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  type text NOT NULL,
  mailbox bigint,
  entry jsonb NOT NULL,
  PRIMARY KEY (aid, modseq, seq)
);
CREATE INDEX changes_expunge ON changes (aid, mailbox, modseq) WHERE type = 'expunge';
CREATE TABLE subscriptions (
  aid bigint NOT NULL REFERENCES accounts ON DELETE CASCADE,
  name text COLLATE "C" NOT NULL,
  PRIMARY KEY (aid, name)
);
CREATE TABLE acl (
  aid bigint NOT NULL,
  mailbox bigint NOT NULL,
  identifier text COLLATE "C" NOT NULL,
  rights text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY (aid, mailbox, identifier),
  FOREIGN KEY (aid, mailbox) REFERENCES mailboxes ON DELETE CASCADE
);
CREATE TABLE metadata (
  aid bigint NOT NULL REFERENCES accounts ON DELETE CASCADE,
  mailbox bigint NOT NULL,
  name text COLLATE "C" NOT NULL,
  value bytea NOT NULL,
  PRIMARY KEY (aid, mailbox, name)
);
`

/**
 * The groupware tables, keyed by their own account row: calendars and contacts need no mail account. Bytes
 * stay in the row exactly; the index columns and `gw_instances` narrow a query in SQL.
 */
export const V1_TO_V2 = `
CREATE TABLE gw_accounts (
  gid bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text COLLATE "C" NOT NULL UNIQUE,
  token bigint NOT NULL DEFAULT 0,
  trimmed_below bigint NOT NULL DEFAULT 1,
  seeded boolean NOT NULL DEFAULT false,
  storage bigint NOT NULL DEFAULT 0
);
CREATE TABLE gw_collections (
  gid bigint NOT NULL REFERENCES gw_accounts ON DELETE CASCADE,
  id text COLLATE "C" NOT NULL,
  kind text NOT NULL,
  name text COLLATE "C" NOT NULL,
  props text NOT NULL,
  sync_token bigint NOT NULL,
  created_token bigint NOT NULL,
  PRIMARY KEY (gid, id),
  UNIQUE (gid, kind, name)
);
CREATE TABLE gw_objects (
  gid bigint NOT NULL,
  id text COLLATE "C" NOT NULL,
  collection text COLLATE "C" NOT NULL,
  name text COLLATE "C" NOT NULL,
  uid text COLLATE "C" NOT NULL,
  component text,
  floating boolean NOT NULL,
  span_start double precision,
  window_start double precision,
  window_end double precision,
  etag text NOT NULL,
  schedule_tag text,
  content_type text NOT NULL,
  data bytea NOT NULL,
  parsed text NOT NULL,
  modseq bigint NOT NULL,
  created_token bigint NOT NULL,
  PRIMARY KEY (gid, id),
  UNIQUE (gid, collection, name),
  FOREIGN KEY (gid, collection) REFERENCES gw_collections ON DELETE CASCADE
);
CREATE INDEX gw_objects_uid ON gw_objects (gid, uid);
CREATE INDEX gw_objects_modseq ON gw_objects (gid, collection, modseq);
CREATE TABLE gw_instances (
  gid bigint NOT NULL,
  object text COLLATE "C" NOT NULL,
  start_ms double precision NOT NULL,
  end_ms double precision NOT NULL,
  FOREIGN KEY (gid, object) REFERENCES gw_objects ON DELETE CASCADE
);
CREATE INDEX gw_instances_object ON gw_instances (gid, object, start_ms);
CREATE TABLE gw_changes (
  gid bigint NOT NULL REFERENCES gw_accounts ON DELETE CASCADE,
  token bigint NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  kind text NOT NULL,
  collection text COLLATE "C" NOT NULL,
  object text COLLATE "C",
  name text COLLATE "C",
  created_token bigint NOT NULL,
  removed boolean NOT NULL,
  PRIMARY KEY (gid, token, seq)
);
CREATE INDEX gw_changes_collection ON gw_changes (gid, collection, token);
`

/**
 * Sharing (docs/reference/sharing.md §3–§4): a sharee's own \Seen, subscriptions and `/private` metadata, the share
 * index of the installation, and each account's sharing rows (templates, settings, collection ACLs, per-user calendar data, share events) as keyed JSON.
 */
export const V2_TO_V3 = `
CREATE TABLE user_seen (
  aid bigint NOT NULL,
  principal text COLLATE "C" NOT NULL,
  mailbox bigint NOT NULL,
  uid bigint NOT NULL,
  seen boolean NOT NULL,
  modseq bigint NOT NULL,
  PRIMARY KEY (aid, principal, mailbox, uid),
  FOREIGN KEY (aid, mailbox, uid) REFERENCES messages ON DELETE CASCADE
);
CREATE INDEX user_seen_message ON user_seen (aid, mailbox, uid);
CREATE TABLE user_subscriptions (
  aid bigint NOT NULL REFERENCES accounts ON DELETE CASCADE,
  principal text COLLATE "C" NOT NULL,
  name text COLLATE "C" NOT NULL,
  PRIMARY KEY (aid, principal, name)
);
CREATE TABLE user_metadata (
  aid bigint NOT NULL REFERENCES accounts ON DELETE CASCADE,
  principal text COLLATE "C" NOT NULL,
  mailbox bigint NOT NULL,
  name text COLLATE "C" NOT NULL,
  value bytea NOT NULL,
  PRIMARY KEY (aid, principal, mailbox, name)
);
CREATE TABLE share_index (
  account text COLLATE "C" NOT NULL,
  kind text NOT NULL,
  object text COLLATE "C" NOT NULL,
  grantee text COLLATE "C" NOT NULL,
  tenant text COLLATE "C",
  rights text NOT NULL,
  PRIMARY KEY (account, kind, object, grantee)
);
CREATE INDEX share_index_grantee ON share_index (grantee);
CREATE TABLE share_subscribed (
  principal text COLLATE "C" NOT NULL,
  account text COLLATE "C" NOT NULL,
  count integer NOT NULL,
  PRIMARY KEY (principal, account)
);
CREATE TABLE gw_sharing (
  gid bigint NOT NULL REFERENCES gw_accounts ON DELETE CASCADE,
  key text COLLATE "C" NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (gid, key)
);
`

/** `MIGRATIONS[n]` takes a schema from version n to n + 1; version 0 is an empty schema. */
/** The `\Recent` mark of `claimRecent` (driver contract 11). */
export const V3_TO_V4 = `
ALTER TABLE mailboxes ADD COLUMN recent_uid bigint NOT NULL DEFAULT 0;
`

/**
 * Files, keyed by their own account row as the groupware tables are: an account with files needs no mail account.
 * Bytes live in the blob store; a row names a blob by id. The migration creates no rows: the first
 * `FilesService.open` creates the account row, the root and Trash.
 */
export const V4_TO_V5 = `
CREATE TABLE file_accounts (
  fid bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text COLLATE "C" NOT NULL UNIQUE,
  token bigint NOT NULL DEFAULT 0,
  trimmed_below bigint NOT NULL DEFAULT 1,
  seeded boolean NOT NULL DEFAULT false,
  storage bigint NOT NULL DEFAULT 0,
  nodes bigint NOT NULL DEFAULT 0
);
CREATE TABLE file_nodes (
  fid bigint NOT NULL REFERENCES file_accounts ON DELETE CASCADE,
  id text COLLATE "C" NOT NULL,
  parent text COLLATE "C",
  name text COLLATE "C" NOT NULL,
  name_key text COLLATE "C" NOT NULL,
  type smallint NOT NULL,
  role text,
  blob text COLLATE "C",
  size bigint NOT NULL,
  media_type text,
  executable boolean NOT NULL DEFAULT false,
  created bigint NOT NULL,
  modified bigint NOT NULL,
  accessed bigint NOT NULL,
  changed bigint NOT NULL,
  modseq bigint NOT NULL,
  created_token bigint NOT NULL,
  sync_token bigint NOT NULL,
  state smallint NOT NULL DEFAULT 0,
  trashed_at bigint,
  restore_parent text COLLATE "C",
  restore_name text COLLATE "C",
  PRIMARY KEY (fid, id),
  FOREIGN KEY (fid, parent) REFERENCES file_nodes (fid, id),
  CHECK ((type = 1) = (blob IS NOT NULL)),
  CHECK (type = 1 OR size = 0),
  CHECK ((parent IS NULL) = (id = 'root')),
  CHECK (state IN (0, 1, 2))
);
CREATE UNIQUE INDEX file_nodes_sibling ON file_nodes (fid, parent, name_key) WHERE state = 0;
CREATE UNIQUE INDEX file_nodes_role ON file_nodes (fid, role) WHERE role IS NOT NULL AND state = 0;
CREATE INDEX file_nodes_parent ON file_nodes (fid, parent);
CREATE INDEX file_nodes_blob ON file_nodes (fid, blob) WHERE blob IS NOT NULL;
CREATE INDEX file_nodes_state ON file_nodes (fid, state) WHERE state <> 0;
CREATE INDEX file_nodes_trashed ON file_nodes (fid, trashed_at) WHERE trashed_at IS NOT NULL;
CREATE TABLE file_acl (
  fid bigint NOT NULL,
  node text COLLATE "C" NOT NULL,
  grantee text COLLATE "C" NOT NULL,
  rights text NOT NULL,
  PRIMARY KEY (fid, node, grantee),
  FOREIGN KEY (fid, node) REFERENCES file_nodes ON DELETE CASCADE
);
CREATE INDEX file_acl_grantee ON file_acl (fid, grantee);
CREATE TABLE file_subscriptions (
  fid bigint NOT NULL,
  principal text COLLATE "C" NOT NULL,
  node text COLLATE "C" NOT NULL,
  subscribed boolean NOT NULL,
  PRIMARY KEY (fid, principal, node),
  FOREIGN KEY (fid, node) REFERENCES file_nodes ON DELETE CASCADE
);
CREATE INDEX file_subscriptions_node ON file_subscriptions (fid, node);
CREATE TABLE file_locks (
  fid bigint NOT NULL,
  token text COLLATE "C" NOT NULL,
  node text COLLATE "C" NOT NULL,
  principal text COLLATE "C" NOT NULL,
  owner text,
  infinite boolean NOT NULL,
  expires bigint NOT NULL,
  created bigint NOT NULL,
  PRIMARY KEY (fid, token),
  FOREIGN KEY (fid, node) REFERENCES file_nodes ON DELETE CASCADE
);
CREATE INDEX file_locks_node ON file_locks (fid, node);
CREATE INDEX file_locks_expires ON file_locks (fid, expires);
CREATE TABLE file_changes (
  fid bigint NOT NULL REFERENCES file_accounts ON DELETE CASCADE,
  token bigint NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  node text COLLATE "C" NOT NULL,
  parent text COLLATE "C",
  name text COLLATE "C" NOT NULL,
  op text NOT NULL,
  is_dir boolean NOT NULL,
  created_token bigint NOT NULL,
  PRIMARY KEY (fid, token, seq)
);
CREATE INDEX file_changes_parent ON file_changes (fid, parent, token);
CREATE INDEX file_changes_node ON file_changes (fid, node, token);
`

export const MIGRATIONS: readonly string[] = [SCHEMA_V1, V1_TO_V2, V2_TO_V3, V3_TO_V4, V4_TO_V5]

export const SCHEMA_VERSION = MIGRATIONS.length

/** Mailbox id 0 in `metadata` holds the server entries (RFC 5464 mailbox ""). */
export const SERVER_METADATA = 0

export const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

/**
 * Creates the schema if needed and applies every missing migration in one transaction. A transaction-scoped advisory
 * lock per schema makes concurrent calls wait for each other; the loser then sees the new version and does nothing.
 */
export async function migrateSchema(
  pool: Db,
  schema: string,
  target = SCHEMA_VERSION,
  signal?: AbortSignal,
): Promise<{ from: number; to: number }> {
  return transaction(
    pool,
    { retries: 3 },
    async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`haraka-store:${schema}`])
      await tx.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`)
      await tx.query('CREATE TABLE IF NOT EXISTS schema_version (version integer NOT NULL)')
      const from = (await row<{ version: number }>(tx, 'SELECT version FROM schema_version'))?.version ?? 0
      if (from > SCHEMA_VERSION)
        throw new StoreError(
          'STORE_SCHEMA',
          `schema ${schema} is at version ${from}, newer than this driver's ${SCHEMA_VERSION}`,
        )
      for (let v = from; v < target; v++) await tx.query(MIGRATIONS[v] as string)
      const to = Math.max(from, target)
      if (from === 0) await tx.query('INSERT INTO schema_version VALUES ($1)', [to])
      else await tx.query('UPDATE schema_version SET version = $1', [to])
      return { from, to }
    },
    signal,
  )
}
