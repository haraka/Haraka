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
