import { createHash, type JsonWebKey, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type { AccountId, Cancellable, DomainName, PrincipalId, TenantId } from 'haraka/core'
import type {
  AddressResolution,
  AliasInfo,
  DirectoryAdmin,
  DirectoryBackend,
  DomainInfo,
  PasswordCheck,
  Principal,
  PrincipalKind,
  PrincipalQuery,
  PrincipalRole,
  Quota,
  ScramSecrets,
  StoredCredential,
  TenantInfo,
  WebAuthnCredential,
  WebAuthnStore,
} from 'haraka/sasl'
import {
  DEFAULT_SCRYPT,
  hashPassword,
  needsRehash,
  preparePassword,
  type ScryptParams,
  verifyPassword,
} from 'haraka/sasl'
import { cramMd5Contexts } from 'haraka/sasl'
import { DEFAULT_SCRAM_ITERATIONS, scramSecrets } from 'haraka/sasl'
import { base32Encode } from '../totp.ts'
import type { Locale } from 'haraka/i18n'
import { parseLanguage } from './domain-language.ts'
import { DirectoryError } from './errors.ts'
import { seal, unseal } from './sealed.ts'
import { parseDomain } from 'haraka/idna'
import {
  domainKey,
  domainSeparators,
  type ResolveSource,
  resolveAddress,
  separatorsProblem,
  splitAddress,
} from './resolve.ts'
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts'
import { SqlMaskedEmails } from './masked-sql.ts'
import type { MaskedRandom } from './masked-words.ts'
import type { SqlDb, SqlRow, SqlValue } from './sql-db.ts'

export interface SqlDirectoryOptions {
  readonly db: SqlDb
  readonly name?: string
  /** RFC 5233 subaddress separators. Default `+`. */
  readonly separators?: string
  readonly scrypt?: ScryptParams
  readonly scramIterations?: number
  /** Also keep CRAM-MD5 contexts when a password is set (password-equivalent for CRAM-MD5 only; off by default). */
  readonly cramMd5?: boolean
  /** Seals TOTP secrets at rest (AES-256-GCM); from `sealKey(auth.ini [main] secret_key)`. */
  readonly secretKey?: Uint8Array
  readonly now?: () => number
  readonly newId?: (prefix: string) => string
  /** Masked address words and digits; default `crypto.randomInt`. */
  readonly random?: MaskedRandom
  /** How often a watched principal's masked addresses are read for another process's writes; default 3 s. */
  readonly maskedPollMs?: number
}

const KINDS: readonly PrincipalKind[] = ['individual', 'group', 'list', 'shared', 'resource', 'domain', 'tenant']
const ROLES: readonly PrincipalRole[] = ['operator', 'tenant-admin']
const WITH_ACCOUNT: readonly PrincipalKind[] = ['individual', 'shared', 'resource', 'list']
const WITH_MEMBERS: readonly PrincipalKind[] = ['group', 'list']
const DOMAIN_KINDS: readonly DomainInfo['kind'][] = ['local', 'relay', 'alias']
/** A `last_used_at` write at most this often per credential, so a client polling every minute is not a write each. */
const LAST_USED_GRANULARITY_MS = 5 * 60_000

const base32 = (bytes: Uint8Array) => base32Encode(bytes).toLowerCase()

export const randomId = (prefix: string) => `${prefix}${base32(randomBytes(10))}`
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
const str = (v: unknown) => v as string
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64')

/** Logins and addresses compare case-insensitively; they are stored lower-cased. */
export function normalizeLogin(login: string): string {
  const parts = splitAddress(login.trim())
  return parts ? `${parts.local}@${parts.domain}` : login.trim().toLowerCase()
}

export function normalizeAddress(address: string): string {
  const parts = splitAddress(address.trim())
  if (!parts || /\s/.test(address.trim())) throw new DirectoryError('DIRECTORY_INVALID', `not an address: ${address}`)
  return `${parts.local}@${parts.domain}`
}

function normalizeDomain(name: string): DomainName {
  const parsed = parseDomain(name)
  if (!parsed.ok) throw new DirectoryError('DIRECTORY_INVALID', `not a domain name: ${name} (${parsed.reason})`)
  return parsed.domain as DomainName
}

/** App passwords are 128 random bits, shown once, in groups of four for typing (`abcd-efgh-...`). */
export function newAppPassword(): string {
  return base32(randomBytes(16)).slice(0, 24).match(/.{4}/g)?.join('-') as string
}

const APP_PASSWORD = /^[a-z2-7]{4}(?:-[a-z2-7]{4}){5}$/

export async function migrate(db: SqlDb, signal?: Cancellable): Promise<{ from: number; to: number }> {
  return db.transaction(async (tx) => {
    if (tx.dialect === 'postgres') {
      await tx.all("SELECT pg_advisory_xact_lock(hashtextextended('haraka-directory:' || current_schema(), 0))")
    }
    await tx.run('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')
    const rows = await tx.all('SELECT version FROM schema_version')
    const from = rows.length ? Number(rows[0]?.version) : 0
    if (from > SCHEMA_VERSION) {
      throw new DirectoryError(
        'DIRECTORY_SCHEMA',
        `directory schema v${from} is newer than this build (v${SCHEMA_VERSION})`,
      )
    }
    for (const step of MIGRATIONS.slice(from))
      for (const statement of step) await (typeof statement === 'string' ? tx.run(statement) : statement(tx))
    if (from === 0) await tx.run('INSERT INTO schema_version (version) VALUES ($1)', [SCHEMA_VERSION])
    else await tx.run('UPDATE schema_version SET version = $1', [SCHEMA_VERSION])
    return { from, to: SCHEMA_VERSION }
  }, signal)
}

/**
 * The internal directory (07 §4.3 `directory/`) on any `SqlDb`: SQLite for one node, Postgres for several. Holds
 * principals, domains, aliases, tenants, quotas, roles and credentials (scrypt hash, SCRAM keys, app passwords, TOTP).
 */
export class SqlDirectory implements DirectoryBackend, ResolveSource {
  readonly name: string
  readonly capabilities = { write: true, scram: true, appPasswords: true, groups: true, subaddress: true } as const
  readonly admin: DirectoryAdmin
  readonly masked: SqlMaskedEmails
  readonly totp: NonNullable<DirectoryBackend['totp']>
  readonly webauthn: WebAuthnStore
  readonly db: SqlDb
  readonly #separators: string
  readonly #scrypt: ScryptParams
  readonly #scramIterations: number
  readonly #cramMd5: boolean
  readonly secretKey: Uint8Array | null
  readonly #now: () => number
  readonly #newId: (prefix: string) => string

  constructor(options: SqlDirectoryOptions) {
    this.db = options.db
    this.name = options.name ?? `sql-${options.db.dialect}`
    this.#separators = options.separators ?? '+'
    this.#scrypt = options.scrypt ?? DEFAULT_SCRYPT
    this.#scramIterations = options.scramIterations ?? DEFAULT_SCRAM_ITERATIONS
    this.#cramMd5 = options.cramMd5 ?? false
    this.secretKey = options.secretKey ?? null
    this.#now = options.now ?? Date.now
    this.#newId = options.newId ?? randomId
    this.admin = new SqlDirectoryAdmin(this, this.#now, this.#newId)
    this.masked = new SqlMaskedEmails({
      db: this.db,
      principal: (id, signal, db) => this.principal(id, signal, db),
      separators: this.#separators,
      now: this.#now,
      newId: this.#newId,
      random: options.random ?? ((n) => randomInt(n)),
      ...(options.maskedPollMs !== undefined && { pollMs: options.maskedPollMs }),
    })
    this.webauthn = {
      find: async (credentialId, signal) => {
        const rows = await this.db.all('SELECT * FROM webauthn_credentials WHERE id = $1', [credentialId], signal)
        return rows[0] ? webauthnFrom(rows[0]) : null
      },
      list: async (principal, signal) =>
        (
          await this.db.all(
            'SELECT * FROM webauthn_credentials WHERE principal = $1 ORDER BY created_at, id',
            [principal],
            signal,
          )
        ).map(webauthnFrom),
      add: async (c, signal) => {
        await this.db.run(
          `INSERT INTO webauthn_credentials (id, principal, public_key, sign_count, label, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [c.id, c.principal, JSON.stringify(c.publicKey), c.signCount, c.label ?? null, c.createdAt],
          signal,
        )
      },
      used: async (credentialId, signCount, at, signal) =>
        (await this.db.run(
          `UPDATE webauthn_credentials SET sign_count = $1, last_used_at = $2
           WHERE id = $3 AND (sign_count < $1 OR (sign_count = 0 AND $1 = 0))`,
          [signCount, at, credentialId],
          signal,
        )) === 1,
    }
    this.totp = {
      secret: async (principal, signal) => {
        const rows = await this.db.all(
          "SELECT secret FROM credentials WHERE principal = $1 AND kind = 'totp'",
          [principal],
          signal,
        )
        return rows.length ? unseal(this.secretKey, str(rows[0]?.secret)) : null
      },
      consume: async (principal, step, signal) =>
        (await this.db.run(
          "UPDATE credentials SET last_used_at = $1 WHERE principal = $2 AND kind = 'totp' AND (last_used_at IS NULL OR last_used_at < $1)",
          [step, principal],
          signal,
        )) === 1,
    }
  }

  async #readPrincipal(db: SqlDb, row: SqlRow | undefined, signal?: Cancellable): Promise<Principal | null> {
    if (!row) return null
    return (await readPrincipals(db, [row], signal))[0] as Principal
  }

  async principal(id: PrincipalId, signal?: Cancellable, db: SqlDb = this.db): Promise<Principal | null> {
    const rows = await db.all('SELECT * FROM principals WHERE id = $1', [id], signal)
    return this.#readPrincipal(db, rows[0], signal)
  }

  async principalByAccount(account: AccountId, signal?: Cancellable): Promise<Principal | null> {
    const rows = await this.db.all('SELECT * FROM principals WHERE account = $1', [account], signal)
    return this.#readPrincipal(this.db, rows[0], signal)
  }

  async byEmail(address: string, signal?: Cancellable): Promise<Principal | null> {
    const rows = await this.db.all(
      'SELECT p.* FROM principals p JOIN emails e ON e.principal = p.id WHERE e.address = $1',
      [address],
      signal,
    )
    return this.#readPrincipal(this.db, rows[0], signal)
  }

  maskedTarget(address: string, signal?: Cancellable) {
    return this.masked.target(address, signal)
  }

  async alias(address: string, signal?: Cancellable): Promise<readonly string[] | null> {
    const rows = await this.db.all('SELECT targets FROM aliases WHERE address = $1', [address], signal)
    return rows.length ? (JSON.parse(str(rows[0]?.targets)) as string[]) : null
  }

  async lookup(login: string, signal?: Cancellable): Promise<Principal | null> {
    const key = normalizeLogin(login)
    const rows = await this.db.all('SELECT * FROM principals WHERE name = $1', [key], signal)
    if (rows.length) return this.#readPrincipal(this.db, rows[0], signal)
    return key.includes('@') ? this.byEmail(key, signal) : null
  }

  resolveAddress(address: string, signal?: Cancellable): Promise<AddressResolution> {
    return resolveAddress(this, address, { separators: this.#separators }, signal)
  }

  separators(domain: string, signal?: Cancellable): Promise<string | null> {
    return domainSeparators(this, domain, { separators: this.#separators }, signal)
  }

  async domain(name: string, signal?: Cancellable): Promise<DomainInfo | null> {
    const rows = await this.db.all('SELECT * FROM domains WHERE name = $1', [domainKey(name)], signal)
    return rows[0] ? domainFrom(rows[0]) : null
  }

  async firstDomain(signal?: Cancellable): Promise<DomainName | null> {
    const rows = await this.db.all(
      "SELECT name FROM domains WHERE kind = 'local' ORDER BY created_at, name LIMIT 1",
      [],
      signal,
    )
    return rows[0] ? (str(rows[0].name) as DomainName) : null
  }

  async verifyPassword(principal: PrincipalId, password: string, signal?: Cancellable): Promise<PasswordCheck> {
    if (APP_PASSWORD.test(password)) {
      const rows = await this.db.all(
        "SELECT id, scopes, last_used_at FROM credentials WHERE kind = 'app-password' AND secret = $1 AND principal = $2",
        [sha256(password), principal],
        signal,
      )
      const row = rows[0]
      if (row) {
        const now = this.#now()
        if ((num(row.last_used_at) ?? 0) < now - LAST_USED_GRANULARITY_MS) {
          await this.db.run('UPDATE credentials SET last_used_at = $1 WHERE id = $2', [now, str(row.id)], signal)
        }
        return {
          ok: true,
          credential: 'app-password',
          credentialId: str(row.id),
          scopes: row.scopes === null ? [] : (JSON.parse(str(row.scopes)) as string[]),
        }
      }
    }
    const rows = await this.db.all(
      "SELECT secret FROM credentials WHERE principal = $1 AND kind = 'password-hash'",
      [principal],
      signal,
    )
    const hash = rows[0] ? str(rows[0].secret) : null
    if (!hash || !(await verifyPassword(password, hash))) return { ok: false }
    if (needsRehash(hash, this.#scrypt)) await this.admin.setPassword(principal, password, signal)
    return { ok: true, credential: 'password' }
  }

  #decoyHash: Promise<string> | undefined

  async decoyPassword(_login: string, password: string): Promise<void> {
    this.#decoyHash ??= hashPassword(randomBytes(16).toString('base64'), this.#scrypt)
    await verifyPassword(password, await this.#decoyHash)
  }

  async scramSecrets(
    principal: PrincipalId,
    _mechanism: 'SCRAM-SHA-256',
    signal?: Cancellable,
  ): Promise<ScramSecrets | null> {
    const rows = await this.db.all(
      "SELECT secret FROM credentials WHERE principal = $1 AND kind = 'scram-sha-256'",
      [principal],
      signal,
    )
    if (!rows[0]) return null
    const s = JSON.parse(str(rows[0].secret)) as {
      salt: string
      iterations: number
      storedKey: string
      serverKey: string
    }
    return {
      salt: Buffer.from(s.salt, 'base64'),
      iterations: s.iterations,
      storedKey: Buffer.from(s.storedKey, 'base64'),
      serverKey: Buffer.from(s.serverKey, 'base64'),
    }
  }

  async cramMd5(principal: PrincipalId, signal?: Cancellable): Promise<string | null> {
    const rows = await this.db.all(
      "SELECT secret FROM credentials WHERE principal = $1 AND kind = 'cram-md5'",
      [principal],
      signal,
    )
    return rows[0] ? str(rows[0].secret) : null
  }

  async credentials(principal: PrincipalId, signal?: Cancellable): Promise<readonly StoredCredential[]> {
    const rows = await this.db.all(
      `SELECT id, kind, label, scopes, created_at, last_used_at FROM credentials WHERE principal = $1
       UNION ALL SELECT id, 'webauthn' AS kind, label, NULL AS scopes, created_at, last_used_at
       FROM webauthn_credentials WHERE principal = $1 ORDER BY created_at, id`,
      [principal],
      signal,
    )
    return rows.map(credentialFrom)
  }

  /** Secrets for a new password: the scrypt hash and the SCRAM keys, both from the same input. */
  async passwordRows(password: string): Promise<{ hash: string; scram: string; cram: string | null }> {
    const [hash, scram] = await Promise.all([
      hashPassword(password, this.#scrypt),
      scramSecrets(password, this.#scramIterations),
    ])
    return {
      hash,
      scram: JSON.stringify({
        salt: b64(scram.salt),
        iterations: scram.iterations,
        storedKey: b64(scram.storedKey),
        serverKey: b64(scram.serverKey),
      }),
      cram: this.#cramMd5 ? cramMd5Contexts(Buffer.from(preparePassword(password))) : null,
    }
  }

  close(): Promise<void> {
    return this.db.close()
  }
}

/**
 * Principals from their rows: one read each for the emails, the members and the memberships of all of them. The id
 * list is padded to a power of two (repeating the last id), so a page of any size uses one of a few statements.
 */
async function readPrincipals(db: SqlDb, rows: readonly SqlRow[], signal?: Cancellable): Promise<Principal[]> {
  const ids = rows.map((r) => str(r.id))
  const size = 2 ** Math.ceil(Math.log2(ids.length))
  const params = [...ids, ...Array<string>(size - ids.length).fill(ids.at(-1) as string)]
  const list = params.map((_, i) => `$${i + 1}`).join(', ')
  const [emails, members, memberOf] = await Promise.all([
    db.all(`SELECT principal, address FROM emails WHERE principal IN (${list}) ORDER BY position`, params, signal),
    db.all(`SELECT parent, member FROM members WHERE parent IN (${list}) ORDER BY member`, params, signal),
    db.all(`SELECT member, parent FROM members WHERE member IN (${list}) ORDER BY parent`, params, signal),
  ])
  const group = (list: readonly SqlRow[], key: string, value: string) => {
    const out = new Map<string, string[]>()
    for (const r of list) {
      const k = str(r[key])
      const values = out.get(k)
      if (values) values.push(str(r[value]))
      else out.set(k, [str(r[value])])
    }
    return out
  }
  const emailsOf = group(emails, 'principal', 'address')
  const membersOf = group(members, 'parent', 'member')
  const parentsOf = group(memberOf, 'member', 'parent')
  return rows.map((row) => {
    const id = str(row.id)
    const storage = num(row.quota_storage)
    const messages = num(row.quota_messages)
    const mailboxes = num(row.quota_mailboxes)
    const quota: Quota | undefined =
      storage === null && messages === null && mailboxes === null ? undefined : { storage, messages, mailboxes }
    const roles = JSON.parse(str(row.roles)) as PrincipalRole[]
    return {
      id: id as PrincipalId,
      kind: str(row.kind) as PrincipalKind,
      name: str(row.name),
      tenant: (row.tenant ?? null) as TenantId | null,
      account: (row.account ?? null) as AccountId | null,
      emails: emailsOf.get(id) ?? [],
      ...(row.display_name === null ? {} : { displayName: str(row.display_name) }),
      disabled: Number(row.disabled) === 1,
      ...(quota ? { quota } : {}),
      ...(WITH_MEMBERS.includes(str(row.kind) as PrincipalKind)
        ? { members: (membersOf.get(id) ?? []) as PrincipalId[] }
        : {}),
      memberOf: (parentsOf.get(id) ?? []) as PrincipalId[],
      ...(roles.length ? { roles } : {}),
    }
  })
}

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, '\\$&')

/**
 * A deleted domain takes its DMARC data with it (children go by cascade). Reports name the domain they describe, so
 * a subdomain's reports go too unless that subdomain is a domain of its own. Failures and alerts name the receiving domain.
 */
async function deleteDmarcData(tx: SqlDb, key: string, signal?: Cancellable): Promise<void> {
  const subdomains = await tx.all(
    "SELECT name FROM domains WHERE name LIKE $1 ESCAPE '\\'",
    [`%.${likeEscape(key)}`],
    signal,
  )
  const params: SqlValue[] = [key, `%.${likeEscape(key)}`]
  let keep = ''
  for (const { name } of subdomains) {
    params.push(str(name), `%.${likeEscape(str(name))}`)
    keep += ` AND domain <> $${params.length - 1} AND domain NOT LIKE $${params.length} ESCAPE '\\'`
  }
  await tx.run(`DELETE FROM dmarc_reports WHERE (domain = $1 OR domain LIKE $2 ESCAPE '\\')${keep}`, params, signal)
  for (const table of ['dmarc_failures', 'dmarc_alerts'])
    await tx.run(`DELETE FROM ${table} WHERE domain = $1`, [key], signal)
}

function domainFrom(row: SqlRow): DomainInfo {
  return {
    name: str(row.name) as DomainName,
    tenant: (row.tenant ?? null) as TenantId | null,
    kind: str(row.kind) as DomainInfo['kind'],
    ...(row.alias_of === null ? {} : { aliasOf: str(row.alias_of) as DomainName }),
    ...(row.catch_all === null ? {} : { catchAll: str(row.catch_all) as PrincipalId }),
    ...(row.separators === null ? {} : { separators: str(row.separators) }),
    ...(row.masked_email === null ? {} : { maskedEmail: Number(row.masked_email) === 1 }),
    ...(row.booking_pages === null ? {} : { bookingPages: Number(row.booking_pages) === 1 }),
    ...(row.video_calls === null ? {} : { videoCalls: Number(row.video_calls) === 1 }),
    ...(row.files_enabled === null ? {} : { files: Number(row.files_enabled) === 1 }),
    ...(row.language === null ? {} : { language: str(row.language) as Locale }),
    ...(row.dmarc_reports === null ? {} : { dmarcReports: Number(row.dmarc_reports) === 1 }),
  }
}

function webauthnFrom(row: SqlRow): WebAuthnCredential {
  return {
    id: str(row.id),
    principal: str(row.principal) as PrincipalId,
    publicKey: JSON.parse(str(row.public_key)) as JsonWebKey,
    signCount: Number(row.sign_count),
    ...(row.label === null ? {} : { label: str(row.label) }),
    createdAt: Number(row.created_at),
  }
}

function credentialFrom(row: SqlRow): StoredCredential {
  const lastUsed = num(row.last_used_at)
  return {
    kind: str(row.kind) as StoredCredential['kind'],
    id: str(row.id),
    ...(row.scopes === null ? {} : { scopes: JSON.parse(str(row.scopes)) as string[] }),
    ...(row.label === null ? {} : { label: str(row.label) }),
    createdAt: Number(row.created_at),
    // A TOTP row keeps its last accepted time step there, not a time.
    ...(lastUsed === null || row.kind === 'totp' ? {} : { lastUsedAt: lastUsed }),
  }
}

const tenantFilter = (tenant: TenantId | null | undefined, column: string, params: SqlValue[]): string => {
  if (tenant === undefined) return ''
  if (tenant === null) return ` AND ${column} IS NULL`
  params.push(tenant)
  return ` AND ${column} = $${params.length}`
}

class SqlDirectoryAdmin implements DirectoryAdmin {
  readonly #dir: SqlDirectory
  readonly #now: () => number
  readonly #newId: (prefix: string) => string

  constructor(dir: SqlDirectory, now: () => number, newId: (prefix: string) => string) {
    this.#dir = dir
    this.#now = now
    this.#newId = newId
  }

  get #db() {
    return this.#dir.db
  }

  async upsertPrincipal(
    input: Omit<Principal, 'id'> & { readonly id?: PrincipalId },
    signal?: Cancellable,
  ): Promise<Principal> {
    if (!KINDS.includes(input.kind))
      throw new DirectoryError('DIRECTORY_INVALID', `unknown principal kind: ${input.kind}`)
    const name = normalizeLogin(input.name)
    if (!name || /[\s\0]/.test(name))
      throw new DirectoryError('DIRECTORY_INVALID', 'a principal needs a name without spaces')
    const emails = [...new Set(input.emails.map(normalizeAddress))]
    const roles = [...new Set(input.roles ?? [])]
    for (const role of roles)
      if (!ROLES.includes(role)) throw new DirectoryError('DIRECTORY_INVALID', `unknown role: ${role}`)
    const members = [...new Set(input.members ?? [])]
    if (members.length && !WITH_MEMBERS.includes(input.kind)) {
      throw new DirectoryError('DIRECTORY_INVALID', `a ${input.kind} principal has no members`)
    }
    const now = this.#now()
    return this.#db.transaction(async (tx) => {
      for (const email of emails) {
        const domain = (
          await tx.all('SELECT kind FROM domains WHERE name = $1', [email.split('@')[1] as string], signal)
        )[0]
        if (domain?.kind !== 'local') throw new DirectoryError('DIRECTORY_INVALID', `${email}: not a local domain`)
      }
      const existing = input.id
        ? (await tx.all('SELECT * FROM principals WHERE id = $1', [input.id], signal))[0]
        : undefined
      const id = (input.id ?? this.#newId('p')) as PrincipalId
      if ((await tx.all('SELECT 1 FROM principals WHERE name = $1 AND id <> $2', [name, id], signal)).length)
        throw new DirectoryError('DIRECTORY_CONFLICT', `${name} already exists`)
      // `lookup` tries names before addresses, so a name that is another principal's address would take its logins
      const nameTaken = await tx.all('SELECT 1 FROM emails WHERE address = $1 AND principal <> $2', [name, id], signal)
      if (nameTaken.length) throw new DirectoryError('DIRECTORY_CONFLICT', `${name} is another principal's address`)
      for (const email of emails) {
        if ((await tx.all('SELECT 1 FROM principals WHERE name = $1 AND id <> $2', [email, id], signal)).length)
          throw new DirectoryError('DIRECTORY_CONFLICT', `${email} is another principal's login name`)
      }
      const account = WITH_ACCOUNT.includes(input.kind)
        ? (input.account ?? (existing?.account as AccountId | null | undefined) ?? (this.#newId('a') as AccountId))
        : null
      const q = input.quota
      const row: SqlValue[] = [
        input.kind,
        name,
        input.tenant,
        account,
        input.displayName ?? null,
        input.disabled ? 1 : 0,
        q?.storage ?? null,
        q?.messages ?? null,
        q?.mailboxes ?? null,
        JSON.stringify(roles),
        now,
        id,
      ]
      if (existing) {
        await tx.run(
          `UPDATE principals SET kind = $1, name = $2, tenant = $3, account = $4, display_name = $5, disabled = $6,
           quota_storage = $7, quota_messages = $8, quota_mailboxes = $9, roles = $10, updated_at = $11 WHERE id = $12`,
          row,
          signal,
        )
        await tx.run('DELETE FROM emails WHERE principal = $1', [id], signal)
        await tx.run('DELETE FROM members WHERE parent = $1', [id], signal)
      } else {
        await tx.run(
          `INSERT INTO principals (kind, name, tenant, account, display_name, disabled, quota_storage, quota_messages,
           quota_mailboxes, roles, updated_at, id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $11)`,
          row,
          signal,
        )
      }
      // `lookup` reads logins before addresses: a login equal to another principal's address would take it over
      if ((await tx.all('SELECT 1 FROM emails WHERE address = $1 AND principal <> $2', [name, id], signal)).length) {
        throw new DirectoryError('DIRECTORY_CONFLICT', `${name} is another principal's address`)
      }
      for (const [position, email] of emails.entries()) {
        if ((await tx.all('SELECT 1 FROM aliases WHERE address = $1', [email], signal)).length) {
          throw new DirectoryError('DIRECTORY_CONFLICT', `${email} is an alias`)
        }
        if ((await tx.all('SELECT 1 FROM masked_emails WHERE address = $1', [email], signal)).length) {
          throw new DirectoryError('DIRECTORY_CONFLICT', `${email} is a masked address`)
        }
        if ((await tx.all('SELECT 1 FROM principals WHERE name = $1 AND id <> $2', [email, id], signal)).length) {
          throw new DirectoryError('DIRECTORY_CONFLICT', `${email} is another principal's login`)
        }
        await tx.run(
          'INSERT INTO emails (address, principal, position) VALUES ($1, $2, $3)',
          [email, id, position],
          signal,
        )
      }
      for (const member of members) {
        if (member === id) throw new DirectoryError('DIRECTORY_INVALID', 'a principal cannot be its own member')
        await tx.run('INSERT INTO members (parent, member) VALUES ($1, $2)', [id, member], signal)
      }
      return (await this.#dir.principal(id, signal, tx)) as Principal
    }, signal)
  }

  async deletePrincipal(id: PrincipalId, signal?: Cancellable): Promise<void> {
    const n = await this.#db.run('DELETE FROM principals WHERE id = $1', [id], signal)
    if (n === 0) throw new DirectoryError('DIRECTORY_NOT_FOUND', `no principal ${id}`)
  }

  async #requirePrincipal(db: SqlDb, id: PrincipalId, signal?: Cancellable) {
    if (!(await db.all('SELECT 1 FROM principals WHERE id = $1', [id], signal)).length) {
      throw new DirectoryError('DIRECTORY_NOT_FOUND', `no principal ${id}`)
    }
  }

  async setPassword(id: PrincipalId, password: string, signal?: Cancellable): Promise<void> {
    if (!password) throw new DirectoryError('DIRECTORY_INVALID', 'empty password')
    const { hash, scram, cram } = await this.#dir.passwordRows(password)
    const now = this.#now()
    await this.#db.transaction(async (tx) => {
      await this.#requirePrincipal(tx, id, signal)
      await tx.run(
        "DELETE FROM credentials WHERE principal = $1 AND kind IN ('password-hash', 'scram-sha-256', 'cram-md5')",
        [id],
        signal,
      )
      const insert = 'INSERT INTO credentials (id, principal, kind, secret, created_at) VALUES ($1, $2, $3, $4, $5)'
      await tx.run(insert, [this.#newId('c'), id, 'password-hash', hash, now], signal)
      await tx.run(insert, [this.#newId('c'), id, 'scram-sha-256', scram, now], signal)
      if (cram) await tx.run(insert, [this.#newId('c'), id, 'cram-md5', cram, now], signal)
    }, signal)
  }

  async createAppPassword(
    id: PrincipalId,
    label: string,
    scopes: readonly string[],
    signal?: Cancellable,
  ): Promise<{ readonly credential: StoredCredential; readonly secret: string }> {
    const secret = newAppPassword()
    const credentialId = this.#newId('c')
    const now = this.#now()
    await this.#db.transaction(async (tx) => {
      await this.#requirePrincipal(tx, id, signal)
      await tx.run(
        "INSERT INTO credentials (id, principal, kind, secret, label, scopes, created_at) VALUES ($1, $2, 'app-password', $3, $4, $5, $6)",
        [credentialId, id, sha256(secret), label, JSON.stringify([...scopes]), now],
        signal,
      )
    }, signal)
    return {
      credential: { kind: 'app-password', id: credentialId, scopes: [...scopes], label, createdAt: now },
      secret,
    }
  }

  async revokeCredential(id: PrincipalId, credentialId: string, signal?: Cancellable): Promise<void> {
    const n =
      (await this.#db.run('DELETE FROM credentials WHERE principal = $1 AND id = $2', [id, credentialId], signal)) +
      (await this.#db.run(
        'DELETE FROM webauthn_credentials WHERE principal = $1 AND id = $2',
        [id, credentialId],
        signal,
      ))
    if (n === 0) throw new DirectoryError('DIRECTORY_NOT_FOUND', `no credential ${credentialId}`)
  }

  async setTotp(id: PrincipalId, secret: string | null, signal?: Cancellable): Promise<void> {
    await this.#db.transaction(async (tx) => {
      await this.#requirePrincipal(tx, id, signal)
      await tx.run("DELETE FROM credentials WHERE principal = $1 AND kind = 'totp'", [id], signal)
      if (secret === null) return
      await tx.run(
        "INSERT INTO credentials (id, principal, kind, secret, label, created_at) VALUES ($1, $2, 'totp', $3, 'TOTP', $4)",
        [this.#newId('c'), id, this.#dir.secretKey ? seal(this.#dir.secretKey, secret) : secret, this.#now()],
        signal,
      )
    }, signal)
  }

  async upsertDomain(d: DomainInfo, signal?: Cancellable): Promise<void> {
    const name = normalizeDomain(d.name)
    if (!DOMAIN_KINDS.includes(d.kind)) throw new DirectoryError('DIRECTORY_INVALID', `unknown domain kind: ${d.kind}`)
    const aliasOf = d.kind === 'alias' ? normalizeDomain(d.aliasOf ?? '') : null
    if (aliasOf === name) throw new DirectoryError('DIRECTORY_INVALID', 'a domain cannot alias itself')
    const local = d.kind === 'local'
    const problem = local && d.separators !== undefined ? separatorsProblem(d.separators) : null
    if (problem) throw new DirectoryError('DIRECTORY_INVALID', problem)
    const language = parseLanguage(d.language)
    await this.#db.run(
      `INSERT INTO domains (name, tenant, kind, alias_of, catch_all, separators, masked_email, booking_pages, video_calls, files_enabled, language, dmarc_reports, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (name) DO UPDATE SET tenant = excluded.tenant, kind = excluded.kind, alias_of = excluded.alias_of,
       catch_all = excluded.catch_all, separators = excluded.separators, masked_email = excluded.masked_email,
       booking_pages = excluded.booking_pages, video_calls = excluded.video_calls, files_enabled = excluded.files_enabled,
       language = excluded.language, dmarc_reports = excluded.dmarc_reports`,
      [
        name,
        d.tenant,
        d.kind,
        aliasOf,
        local ? (d.catchAll ?? null) : null,
        local ? (d.separators ?? null) : null,
        local && d.maskedEmail !== undefined ? (d.maskedEmail ? 1 : 0) : null,
        local && d.bookingPages !== undefined ? (d.bookingPages ? 1 : 0) : null,
        local && d.videoCalls !== undefined ? (d.videoCalls ? 1 : 0) : null,
        local && d.files !== undefined ? (d.files ? 1 : 0) : null,
        local ? language : null,
        local && d.dmarcReports !== undefined ? (d.dmarcReports ? 1 : 0) : null,
        this.#now(),
      ],
      signal,
    )
  }

  async deleteDomain(name: DomainName, signal?: Cancellable): Promise<void> {
    const key = domainKey(name)
    await this.#db.transaction(async (tx) => {
      const used = await tx.all(
        `SELECT 1 FROM emails WHERE address LIKE $1 ESCAPE '\\' UNION ALL
         SELECT 1 FROM aliases WHERE address LIKE $1 ESCAPE '\\' UNION ALL SELECT 1 FROM domains WHERE alias_of = $2`,
        [`%@${key.replace(/[\\%_]/g, '\\$&')}`, key],
        signal,
      )
      if (used.length) throw new DirectoryError('DIRECTORY_IN_USE', `${key} still has addresses or alias domains`)
      if ((await tx.run('DELETE FROM domains WHERE name = $1', [key], signal)) === 0) {
        throw new DirectoryError('DIRECTORY_NOT_FOUND', `no domain ${key}`)
      }
      await deleteDmarcData(tx, key, signal)
    }, signal)
  }

  async listPrincipals(
    query: PrincipalQuery,
    signal?: Cancellable,
  ): Promise<{ readonly items: readonly Principal[]; readonly next: string | null }> {
    const params: SqlValue[] = []
    let where = 'WHERE 1 = 1'
    where += tenantFilter(query.tenant, 'p.tenant', params)
    if (query.kind) {
      params.push(query.kind)
      where += ` AND p.kind = $${params.length}`
    }
    if (query.search) {
      params.push(`%${query.search.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`)
      const n = params.length
      where += ` AND (p.name LIKE $${n} ESCAPE '\\' OR lower(coalesce(p.display_name, '')) LIKE $${n} ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM emails e WHERE e.principal = p.id AND e.address LIKE $${n} ESCAPE '\\'))`
    }
    if (query.after) {
      params.push(query.after)
      where += ` AND p.name > $${params.length}`
    }
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 1000)
    params.push(limit + 1)
    const rows = await this.#db.all(
      `SELECT p.* FROM principals p ${where} ORDER BY p.name LIMIT $${params.length}`,
      params,
      signal,
    )
    const page = rows.slice(0, limit)
    const items = page.length ? await readPrincipals(this.#db, page, signal) : []
    return { items, next: rows.length > limit ? str(page.at(-1)?.name) : null }
  }

  async listDomains(
    query: { readonly tenant?: TenantId | null },
    signal?: Cancellable,
  ): Promise<readonly DomainInfo[]> {
    const params: SqlValue[] = []
    const rows = await this.#db.all(
      `SELECT * FROM domains WHERE 1 = 1${tenantFilter(query.tenant, 'tenant', params)} ORDER BY name`,
      params,
      signal,
    )
    return rows.map(domainFrom)
  }

  async upsertTenant(t: TenantInfo, signal?: Cancellable): Promise<void> {
    if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(t.id)) throw new DirectoryError('DIRECTORY_INVALID', `bad tenant id: ${t.id}`)
    await this.#db.run(
      'INSERT INTO tenants (id, name, created_at) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET name = excluded.name',
      [t.id, t.name, this.#now()],
      signal,
    )
  }

  async deleteTenant(id: TenantId, signal?: Cancellable): Promise<void> {
    await this.#db.transaction(async (tx) => {
      const used = await tx.all(
        `SELECT 1 FROM principals WHERE tenant = $1 UNION ALL SELECT 1 FROM domains WHERE tenant = $1
         UNION ALL SELECT 1 FROM aliases WHERE tenant = $1`,
        [id],
        signal,
      )
      if (used.length)
        throw new DirectoryError('DIRECTORY_IN_USE', `tenant ${id} still owns principals, domains or aliases`)
      if ((await tx.run('DELETE FROM tenants WHERE id = $1', [id], signal)) === 0) {
        throw new DirectoryError('DIRECTORY_NOT_FOUND', `no tenant ${id}`)
      }
    }, signal)
  }

  async listTenants(signal?: Cancellable): Promise<readonly TenantInfo[]> {
    const rows = await this.#db.all('SELECT id, name FROM tenants ORDER BY id', [], signal)
    return rows.map((r) => ({ id: str(r.id) as TenantId, name: str(r.name) }))
  }

  async upsertAlias(a: AliasInfo, signal?: Cancellable): Promise<void> {
    const address = normalizeAddress(a.address)
    const targets = [...new Set(a.targets.map(normalizeAddress))]
    if (!targets.length) throw new DirectoryError('DIRECTORY_INVALID', 'an alias needs at least one target')
    if (targets.includes(address)) throw new DirectoryError('DIRECTORY_INVALID', 'an alias cannot target itself')
    await this.#db.transaction(async (tx) => {
      const domain = (
        await tx.all('SELECT kind FROM domains WHERE name = $1', [address.split('@')[1] as string], signal)
      )[0]
      if (domain?.kind !== 'local') throw new DirectoryError('DIRECTORY_INVALID', `${address}: not a local domain`)
      if ((await tx.all('SELECT 1 FROM emails WHERE address = $1', [address], signal)).length) {
        throw new DirectoryError('DIRECTORY_CONFLICT', `${address} belongs to a principal`)
      }
      if ((await tx.all('SELECT 1 FROM masked_emails WHERE address = $1', [address], signal)).length) {
        throw new DirectoryError('DIRECTORY_CONFLICT', `${address} is a masked address`)
      }
      await tx.run(
        `INSERT INTO aliases (address, tenant, targets, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (address) DO UPDATE SET tenant = excluded.tenant, targets = excluded.targets`,
        [address, a.tenant, JSON.stringify(targets), this.#now()],
        signal,
      )
    }, signal)
  }

  async deleteAlias(address: string, signal?: Cancellable): Promise<void> {
    if ((await this.#db.run('DELETE FROM aliases WHERE address = $1', [normalizeAddress(address)], signal)) === 0) {
      throw new DirectoryError('DIRECTORY_NOT_FOUND', `no alias ${address}`)
    }
  }

  async listAliases(
    query: { readonly tenant?: TenantId | null; readonly domain?: string },
    signal?: Cancellable,
  ): Promise<readonly AliasInfo[]> {
    const params: SqlValue[] = []
    let where = `WHERE 1 = 1${tenantFilter(query.tenant, 'tenant', params)}`
    if (query.domain) {
      params.push(`%@${domainKey(query.domain).replace(/[\\%_]/g, '\\$&')}`)
      where += ` AND address LIKE $${params.length} ESCAPE '\\'`
    }
    const rows = await this.#db.all(`SELECT * FROM aliases ${where} ORDER BY address`, params, signal)
    return rows.map((r) => ({
      address: str(r.address),
      targets: JSON.parse(str(r.targets)) as string[],
      tenant: (r.tenant ?? null) as TenantId | null,
    }))
  }
}

/** Constant-time string compare for secrets of equal encoding. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
