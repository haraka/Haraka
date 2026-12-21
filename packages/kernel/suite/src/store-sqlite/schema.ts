/** Rows whose flags JSON holds an entry not starting with a backslash: a keyword. Index and query must match it. */
export const KEYWORD_ROWS = `flags GLOB '*[[,]"[^\\]*'`

/**
 * The per-account schema, by version. A version's DDL is frozen once released: an upgrade adds a migration, and
 * the upgrade tests build a store from every frozen version (07 §4.4: never strand a store).
 */
export const SCHEMA_V1 = `
CREATE TABLE account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL,
  modseq INTEGER NOT NULL,
  uidvalidity INTEGER NOT NULL,
  trimmed_below INTEGER NOT NULL,
  next_mailbox INTEGER NOT NULL,
  storage INTEGER NOT NULL,
  messages INTEGER NOT NULL
);
CREATE TABLE mailbox (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  special_use TEXT NOT NULL,
  uidvalidity INTEGER NOT NULL UNIQUE,
  uidnext INTEGER NOT NULL,
  highest_modseq INTEGER NOT NULL,
  modseq INTEGER NOT NULL,
  sort_order INTEGER NOT NULL
);
CREATE TABLE message (
  id INTEGER PRIMARY KEY,
  mailbox TEXT NOT NULL REFERENCES mailbox(id) ON DELETE CASCADE,
  uid INTEGER NOT NULL,
  email_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  blob TEXT NOT NULL,
  size INTEGER NOT NULL,
  internal_date INTEGER NOT NULL,
  save_date INTEGER,
  flags TEXT NOT NULL,
  seen INTEGER NOT NULL,
  deleted INTEGER NOT NULL,
  modseq INTEGER NOT NULL,
  idx TEXT NOT NULL,
  UNIQUE (mailbox, uid)
);
CREATE INDEX message_modseq ON message (mailbox, modseq);
CREATE INDEX message_blob ON message (blob);
CREATE TABLE change (
  pos INTEGER PRIMARY KEY AUTOINCREMENT,
  modseq INTEGER NOT NULL,
  type TEXT NOT NULL,
  mailbox TEXT,
  data TEXT NOT NULL
);
CREATE INDEX change_modseq ON change (modseq);
CREATE INDEX change_expunge ON change (mailbox, modseq) WHERE type = 'expunge';
CREATE TABLE subscription (name TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE acl (
  mailbox TEXT NOT NULL REFERENCES mailbox(id) ON DELETE CASCADE,
  identifier TEXT NOT NULL,
  rights TEXT NOT NULL,
  PRIMARY KEY (mailbox, identifier)
) WITHOUT ROWID;
CREATE TABLE metadata (
  mailbox TEXT NOT NULL,
  name TEXT NOT NULL,
  value BLOB NOT NULL,
  PRIMARY KEY (mailbox, name)
) WITHOUT ROWID;
`

/**
 * The message index leaves the hot `message` rows (status, flag and UID scans read only small rows); the table is
 * rebuilt because dropping a column leaves its rows spread over the old pages. Searches read
 * `message_search` (decoded subject, addresses, header fields, sent date) and `message_body` (the body text, which
 * `message_index.idx` no longer holds). `message_keywords` covers the rows whose flags hold a keyword;
 * `message_status` covers the counts of STATUS and SELECT.
 */
export const V1_TO_V2 = `
CREATE TABLE message_v2 (
  id INTEGER PRIMARY KEY,
  mailbox TEXT NOT NULL REFERENCES mailbox(id) ON DELETE CASCADE,
  uid INTEGER NOT NULL,
  email_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  blob TEXT NOT NULL,
  size INTEGER NOT NULL,
  internal_date INTEGER NOT NULL,
  save_date INTEGER,
  flags TEXT NOT NULL,
  seen INTEGER NOT NULL,
  deleted INTEGER NOT NULL,
  modseq INTEGER NOT NULL,
  UNIQUE (mailbox, uid)
);
INSERT INTO message_v2 SELECT id, mailbox, uid, email_id, thread_id, blob, size, internal_date, save_date, flags, seen,
  deleted, modseq FROM message;
CREATE TABLE message_index (
  id INTEGER PRIMARY KEY REFERENCES message_v2(id) ON DELETE CASCADE,
  idx TEXT NOT NULL
);
CREATE TABLE message_search (
  id INTEGER PRIMARY KEY REFERENCES message_v2(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  from_text TEXT NOT NULL,
  to_text TEXT NOT NULL,
  cc_text TEXT NOT NULL,
  bcc_text TEXT NOT NULL,
  headers TEXT NOT NULL,
  sent_date INTEGER NOT NULL,
  date_header TEXT
);
CREATE TABLE message_body (
  id INTEGER PRIMARY KEY REFERENCES message_v2(id) ON DELETE CASCADE,
  body TEXT NOT NULL
);
INSERT INTO message_index (id, idx) SELECT id, json_remove(idx, '$.text.body') FROM message;
INSERT INTO message_search (id, subject, from_text, to_text, cc_text, bcc_text, headers, sent_date, date_header)
  SELECT id, idx ->> '$.text.subject', idx ->> '$.text.from', idx ->> '$.text.to', idx ->> '$.text.cc',
    idx ->> '$.text.bcc', idx -> '$.text.headers', idx ->> '$.sort.date', idx ->> '$.envelope.date' FROM message;
INSERT INTO message_body (id, body) SELECT id, idx ->> '$.text.body' FROM message;
DROP TABLE message;
ALTER TABLE message_v2 RENAME TO message;
CREATE INDEX message_modseq ON message (mailbox, modseq);
CREATE INDEX message_blob ON message (blob);
CREATE INDEX message_keywords ON message (mailbox, uid) WHERE ${KEYWORD_ROWS};
CREATE INDEX message_status ON message (mailbox, seen, deleted, size, uid);
`

/**
 * The groupware tables live in the account's file, so a groupware write commits in the same group as mail
 * and `deleteAccount` removes both. `gw_object` keeps the bytes exactly beside the parsed form; the index
 * columns and `gw_instance` let a query step skip what cannot match.
 */
export const V2_TO_V3 = `
CREATE TABLE gw_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token INTEGER NOT NULL,
  trimmed_below INTEGER NOT NULL,
  seeded INTEGER NOT NULL,
  storage INTEGER NOT NULL
);
INSERT INTO gw_account VALUES (1, 0, 1, 0, 0);
CREATE TABLE gw_collection (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  props TEXT NOT NULL,
  sync_token INTEGER NOT NULL,
  created_token INTEGER NOT NULL,
  UNIQUE (kind, name)
);
CREATE TABLE gw_object (
  pk INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  collection TEXT NOT NULL REFERENCES gw_collection(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  uid TEXT NOT NULL,
  component TEXT,
  floating INTEGER NOT NULL,
  span_start INTEGER,
  window_start INTEGER,
  window_end INTEGER,
  etag TEXT NOT NULL,
  schedule_tag TEXT,
  content_type TEXT NOT NULL,
  data BLOB NOT NULL,
  parsed TEXT NOT NULL,
  modseq INTEGER NOT NULL,
  created_token INTEGER NOT NULL,
  UNIQUE (collection, name)
);
CREATE INDEX gw_object_uid ON gw_object (uid);
CREATE INDEX gw_object_modseq ON gw_object (collection, modseq);
CREATE TABLE gw_instance (
  object INTEGER NOT NULL REFERENCES gw_object(pk) ON DELETE CASCADE,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL
);
CREATE INDEX gw_instance_object ON gw_instance (object, start);
CREATE TABLE gw_change (
  pos INTEGER PRIMARY KEY AUTOINCREMENT,
  token INTEGER NOT NULL,
  kind TEXT NOT NULL,
  collection TEXT NOT NULL,
  object TEXT,
  name TEXT,
  created_token INTEGER NOT NULL,
  removed INTEGER NOT NULL
);
CREATE INDEX gw_change_token ON gw_change (token);
CREATE INDEX gw_change_collection ON gw_change (collection, token);
`

/**
 * Sharing (docs/reference/sharing.md §3–§4): a sharee's own \Seen, subscriptions and `/private` metadata, and the
 * account's sharing rows (templates, settings, collection ACLs, per-user calendar data, share events) as keyed JSON.
 */
export const V3_TO_V4 = `
CREATE TABLE user_seen (
  principal TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  uid INTEGER NOT NULL,
  seen INTEGER NOT NULL,
  modseq INTEGER NOT NULL,
  PRIMARY KEY (principal, mailbox, uid)
) WITHOUT ROWID;
CREATE INDEX user_seen_message ON user_seen (mailbox, uid);
CREATE TABLE user_subscription (
  principal TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (principal, name)
) WITHOUT ROWID;
CREATE TABLE user_metadata (
  principal TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  name TEXT NOT NULL,
  value BLOB NOT NULL,
  PRIMARY KEY (principal, mailbox, name)
) WITHOUT ROWID;
CREATE TABLE gw_sharing (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
`

/**
 * Files (docs/reference/files.md): the tree, ACLs, locks and change log of an account, in the account's file. Bytes
 * live in the blob store; a row names a blob by id. The migration creates empty tables and the unseeded counter row:
 * the first `FilesService.open` creates the root and Trash, so upgrading a large install touches no data.
 */
export const V4_TO_V5 = `
CREATE TABLE file_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token INTEGER NOT NULL,
  trimmed_below INTEGER NOT NULL,
  seeded INTEGER NOT NULL,
  storage INTEGER NOT NULL,
  nodes INTEGER NOT NULL
);
INSERT INTO file_account VALUES (1, 0, 1, 0, 0, 0);
CREATE TABLE file_node (
  id TEXT PRIMARY KEY,
  parent TEXT REFERENCES file_node(id),
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  type INTEGER NOT NULL,
  role TEXT,
  blob TEXT,
  size INTEGER NOT NULL,
  media_type TEXT,
  executable INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  modified INTEGER NOT NULL,
  accessed INTEGER NOT NULL,
  changed INTEGER NOT NULL,
  modseq INTEGER NOT NULL,
  created_token INTEGER NOT NULL,
  sync_token INTEGER NOT NULL,
  state INTEGER NOT NULL DEFAULT 0,
  trashed_at INTEGER,
  restore_parent TEXT,
  restore_name TEXT,
  CHECK ((type = 1) = (blob IS NOT NULL)),
  CHECK (type = 1 OR size = 0),
  CHECK ((parent IS NULL) = (id = 'root')),
  CHECK (state IN (0, 1, 2))
);
CREATE UNIQUE INDEX file_node_sibling ON file_node (parent, name_key) WHERE state = 0;
CREATE UNIQUE INDEX file_node_role ON file_node (role) WHERE role IS NOT NULL AND state = 0;
CREATE INDEX file_node_parent ON file_node (parent);
CREATE INDEX file_node_blob ON file_node (blob) WHERE blob IS NOT NULL;
CREATE INDEX file_node_state ON file_node (state) WHERE state <> 0;
CREATE INDEX file_node_trashed ON file_node (trashed_at) WHERE trashed_at IS NOT NULL;
CREATE TABLE file_acl (
  node TEXT NOT NULL REFERENCES file_node(id) ON DELETE CASCADE,
  grantee TEXT NOT NULL,
  rights TEXT NOT NULL,
  PRIMARY KEY (node, grantee)
) WITHOUT ROWID;
CREATE INDEX file_acl_grantee ON file_acl (grantee);
CREATE TABLE file_subscription (
  principal TEXT NOT NULL,
  node TEXT NOT NULL REFERENCES file_node(id) ON DELETE CASCADE,
  subscribed INTEGER NOT NULL,
  PRIMARY KEY (principal, node)
) WITHOUT ROWID;
CREATE INDEX file_subscription_node ON file_subscription (node);
CREATE TABLE file_lock (
  token TEXT PRIMARY KEY,
  node TEXT NOT NULL REFERENCES file_node(id) ON DELETE CASCADE,
  principal TEXT NOT NULL,
  owner TEXT,
  infinite INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX file_lock_node ON file_lock (node);
CREATE INDEX file_lock_expires ON file_lock (expires);
CREATE TABLE file_change (
  pos INTEGER PRIMARY KEY AUTOINCREMENT,
  token INTEGER NOT NULL,
  node TEXT NOT NULL,
  parent TEXT,
  name TEXT NOT NULL,
  op TEXT NOT NULL,
  is_dir INTEGER NOT NULL,
  created_token INTEGER NOT NULL
);
CREATE INDEX file_change_token ON file_change (token);
CREATE INDEX file_change_parent ON file_change (parent, token);
CREATE INDEX file_change_node ON file_change (node, token);
`

/** `MIGRATIONS[n]` takes a store from version n to n + 1; version 0 is an empty file. */
export const MIGRATIONS: readonly string[] = [SCHEMA_V1, V1_TO_V2, V2_TO_V3, V3_TO_V4, V4_TO_V5]

export const SCHEMA_VERSION = MIGRATIONS.length
