-- Frozen: the DDL store-postgres schema version 1 shipped with. Never edit; add a migration.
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
