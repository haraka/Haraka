-- Frozen: the DDL store-postgres schema version 4 shipped with. Never edit; add a migration.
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
ALTER TABLE mailboxes ADD COLUMN recent_uid bigint NOT NULL DEFAULT 0;
