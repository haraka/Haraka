import type { SqlDb } from './sql-db.ts'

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

/**
 * v7: a booking page address is unique per mail domain. The registry in the `kv` table (`booking:slug:<address>` →
 * owner account and page id, NUL-separated) moves each address under the mail domain of its owner's primary address, and
 * its value becomes JSON (Postgres text cannot hold NUL, so only SQLite installs have such entries). An entry whose owner
 * is gone stays as it is: nothing reads it.
 */
async function bookingAddressesPerDomain(db: SqlDb): Promise<void> {
  const prefix = 'booking:slug:'
  const old = await db.all(`SELECT key, value FROM kv WHERE key LIKE '${prefix}%' AND key NOT LIKE '${prefix}%:%'`)
  for (const row of old) {
    const key = String(row.key)
    const [account = '', page = ''] = String(row.value).split('\u0000')
    const [owner] = await db.all(
      `SELECT e.address FROM principals p JOIN emails e ON e.principal = p.id
       WHERE p.account = $1 ORDER BY e.position LIMIT 1`,
      [account],
    )
    if (!owner) continue
    const address = String(owner.address)
    const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase()
    await db.run('UPDATE kv SET key = $1, value = $2 WHERE key = $3', [
      `${prefix}${domain}:${key.slice(prefix.length)}`,
      JSON.stringify([account, page]),
      key,
    ])
  }
}

/** v8: whether a domain's accounts may use file storage; NULL: they may. */
export const SCHEMA_V8: readonly string[] = ['ALTER TABLE domains ADD COLUMN files_enabled INTEGER']

/** v9: a domain's default language (a `haraka/i18n` Locale); NULL: the server's. */
export const SCHEMA_V9: readonly string[] = ['ALTER TABLE domains ADD COLUMN language TEXT']

/**
 * v10: DMARC aggregate reports (RFC 7489 §7.2). `dmarc_reports` on a domain switches the intake on for it; NULL: off.
 * Report ids sort by receipt time. A record is (report, seq); its auth rows and the records go with the report.
 */
export const SCHEMA_V10: readonly string[] = [
  'ALTER TABLE domains ADD COLUMN dmarc_reports INTEGER',
  `CREATE TABLE dmarc_reports (
    id TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    org TEXT NOT NULL,
    report_id TEXT NOT NULL,
    email TEXT,
    begin_at BIGINT NOT NULL,
    end_at BIGINT NOT NULL,
    adkim TEXT,
    aspf TEXT,
    p TEXT NOT NULL,
    sp TEXT,
    pct INTEGER,
    received_at BIGINT NOT NULL,
    authenticated INTEGER NOT NULL,
    filed_message_id TEXT,
    UNIQUE (org, report_id, domain)
  )`,
  'CREATE INDEX dmarc_reports_domain ON dmarc_reports(domain, begin_at)',
  'CREATE INDEX dmarc_reports_end ON dmarc_reports(end_at)',
  `CREATE TABLE dmarc_records (
    report TEXT NOT NULL REFERENCES dmarc_reports(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    source_ip TEXT NOT NULL,
    count BIGINT NOT NULL,
    disposition TEXT,
    dkim_aligned INTEGER,
    spf_aligned INTEGER,
    reason TEXT,
    header_from TEXT,
    envelope_from TEXT,
    PRIMARY KEY (report, seq)
  )`,
  `CREATE TABLE dmarc_auth (
    report TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    domain TEXT NOT NULL,
    selector TEXT,
    result TEXT,
    FOREIGN KEY (report, seq) REFERENCES dmarc_records(report, seq) ON DELETE CASCADE
  )`,
  'CREATE INDEX dmarc_auth_record ON dmarc_auth(report, seq)',
  `CREATE TABLE dmarc_failures (
    id TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    org TEXT,
    received_at BIGINT NOT NULL,
    reason TEXT NOT NULL
  )`,
]

/**
 * v11: alerts about a domain's DMARC reports. One row per (domain, kind, item): `item` is the source IP of a failing
 * source, else empty. A condition that returns reopens its row. `detail` is JSON.
 */
export const SCHEMA_V11: readonly string[] = [
  `CREATE TABLE dmarc_alerts (
    id TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    kind TEXT NOT NULL,
    item TEXT NOT NULL,
    severity TEXT NOT NULL,
    opened_at BIGINT NOT NULL,
    last_seen_at BIGINT NOT NULL,
    resolved_at BIGINT,
    acked_at BIGINT,
    notified_at BIGINT,
    detail TEXT NOT NULL,
    UNIQUE (domain, kind, item)
  )`,
]

export type MigrationStep = string | ((db: SqlDb) => Promise<void>)

export const SCHEMA_V7: readonly MigrationStep[] = [bookingAddressesPerDomain]

export const MIGRATIONS: readonly (readonly MigrationStep[])[] = [
  SCHEMA_V1,
  SCHEMA_V2,
  SCHEMA_V3,
  SCHEMA_V4,
  SCHEMA_V5,
  SCHEMA_V6,
  SCHEMA_V7,
  SCHEMA_V8,
  SCHEMA_V9,
  SCHEMA_V10,
  SCHEMA_V11,
]
export const SCHEMA_VERSION = MIGRATIONS.length
