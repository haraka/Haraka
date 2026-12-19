/** One DDL for SQLite and Postgres: TEXT, INTEGER and BIGINT mean the same in both. Timestamps are ms since the epoch. */
export const SCHEMA_V1: readonly string[] = [
  `CREATE TABLE tenants (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at BIGINT NOT NULL
  )`,
  `CREATE TABLE principals (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL UNIQUE,
    tenant TEXT REFERENCES tenants(id),
    account TEXT UNIQUE,
    display_name TEXT,
    disabled INTEGER NOT NULL DEFAULT 0,
    quota_storage BIGINT,
    quota_messages BIGINT,
    quota_mailboxes BIGINT,
    roles TEXT NOT NULL DEFAULT '[]',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
  'CREATE INDEX principals_tenant ON principals(tenant, name)',
  `CREATE TABLE domains (
    name TEXT PRIMARY KEY,
    tenant TEXT REFERENCES tenants(id),
    kind TEXT NOT NULL,
    alias_of TEXT REFERENCES domains(name),
    catch_all TEXT REFERENCES principals(id) ON DELETE SET NULL,
    created_at BIGINT NOT NULL
  )`,
  `CREATE TABLE emails (
    address TEXT PRIMARY KEY,
    principal TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
    position INTEGER NOT NULL
  )`,
  'CREATE INDEX emails_principal ON emails(principal, position)',
  `CREATE TABLE members (
    parent TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
    member TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
    PRIMARY KEY (parent, member)
  )`,
  'CREATE INDEX members_member ON members(member)',
  `CREATE TABLE aliases (
    address TEXT PRIMARY KEY,
    tenant TEXT REFERENCES tenants(id),
    targets TEXT NOT NULL,
    created_at BIGINT NOT NULL
  )`,
  `CREATE TABLE credentials (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    secret TEXT NOT NULL,
    label TEXT,
    scopes TEXT,
    created_at BIGINT NOT NULL,
    last_used_at BIGINT
  )`,
  'CREATE INDEX credentials_principal ON credentials(principal, kind)',
  'CREATE INDEX credentials_secret ON credentials(kind, secret)',
  `CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at BIGINT
  )`,
]

/** v2: WebAuthn credentials (passkeys), looked up by credential id at sign-in. */
export const SCHEMA_V2: readonly string[] = [
  `CREATE TABLE webauthn_credentials (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
    public_key TEXT NOT NULL,
    sign_count BIGINT NOT NULL,
    label TEXT,
    created_at BIGINT NOT NULL,
    last_used_at BIGINT
  )`,
  'CREATE INDEX webauthn_principal ON webauthn_credentials(principal)',
]

/** v3: a domain's own subaddress separators; NULL is the server's. */
export const SCHEMA_V3: readonly string[] = ['ALTER TABLE domains ADD COLUMN separators TEXT']

/**
 * v4: masked addresses, and whether a domain allows them (NULL: only as its accounts' primary domain). `principal` has
 * no foreign key: an address outlives its account, so it is never handed out again.
 */
export const SCHEMA_V4: readonly string[] = [
  `CREATE TABLE masked_emails (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL UNIQUE,
    principal TEXT NOT NULL,
    state TEXT NOT NULL,
    for_domain TEXT NOT NULL,
    description TEXT NOT NULL,
    url TEXT,
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    last_message_at BIGINT,
    destroyed INTEGER NOT NULL DEFAULT 0,
    created_modseq BIGINT NOT NULL,
    modseq BIGINT NOT NULL
  )`,
  'CREATE INDEX masked_emails_principal ON masked_emails(principal, modseq)',
  `CREATE TABLE masked_modseq (
    principal TEXT PRIMARY KEY,
    modseq BIGINT NOT NULL
  )`,
  'ALTER TABLE domains ADD COLUMN masked_email INTEGER',
]

/** v5: whether a domain's accounts may publish booking pages; NULL: they may. */
export const SCHEMA_V5: readonly string[] = ['ALTER TABLE domains ADD COLUMN booking_pages INTEGER']

/** v6: whether a domain's accounts may add video calls to new meetings; NULL: they may. */
export const SCHEMA_V6: readonly string[] = ['ALTER TABLE domains ADD COLUMN video_calls INTEGER']

export const MIGRATIONS: readonly (readonly string[])[] = [
  SCHEMA_V1,
  SCHEMA_V2,
  SCHEMA_V3,
  SCHEMA_V4,
  SCHEMA_V5,
  SCHEMA_V6,
]
export const SCHEMA_VERSION = MIGRATIONS.length
