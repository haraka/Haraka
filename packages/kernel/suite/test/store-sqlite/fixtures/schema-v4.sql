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
CREATE TABLE "message" (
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
CREATE TABLE message_index (
  id INTEGER PRIMARY KEY REFERENCES "message"(id) ON DELETE CASCADE,
  idx TEXT NOT NULL
);
CREATE TABLE message_search (
  id INTEGER PRIMARY KEY REFERENCES "message"(id) ON DELETE CASCADE,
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
  id INTEGER PRIMARY KEY REFERENCES "message"(id) ON DELETE CASCADE,
  body TEXT NOT NULL
);
CREATE INDEX message_modseq ON message (mailbox, modseq);
CREATE INDEX message_blob ON message (blob);
CREATE INDEX message_keywords ON message (mailbox, uid) WHERE flags GLOB '*[[,]"[^\]*';
CREATE INDEX message_status ON message (mailbox, seen, deleted, size, uid);
CREATE TABLE gw_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token INTEGER NOT NULL,
  trimmed_below INTEGER NOT NULL,
  seeded INTEGER NOT NULL,
  storage INTEGER NOT NULL
);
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
