import { randomBytes } from 'node:crypto'
import type { Cancellable, PrincipalId } from 'haraka/core'
import type { SqlDb, SqlRow } from '#auth'
import { type ListSettings, listSettingsDefaults } from './settings.ts'

/** One DDL for SQLite and Postgres, in its own tables beside the directory's (`list_*`, own version table). */
const MIGRATIONS: readonly (readonly string[])[] = [
  [
    `CREATE TABLE list_settings (
      list TEXT PRIMARY KEY,
      settings TEXT NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
    `CREATE TABLE list_subscribers (
      list TEXT NOT NULL,
      address TEXT NOT NULL,
      status TEXT NOT NULL,
      bounces INTEGER NOT NULL DEFAULT 0,
      last_bounce_at BIGINT,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (list, address)
    )`,
    `CREATE TABLE list_confirmations (
      token TEXT PRIMARY KEY,
      list TEXT NOT NULL,
      address TEXT NOT NULL,
      action TEXT NOT NULL,
      created_at BIGINT NOT NULL
    )`,
    'CREATE INDEX list_confirmations_address ON list_confirmations(list, address, action)',
    `CREATE TABLE list_held (
      id TEXT PRIMARY KEY,
      list TEXT NOT NULL,
      sender TEXT NOT NULL,
      subject TEXT NOT NULL,
      mail_from TEXT NOT NULL,
      remote_ip TEXT,
      size BIGINT NOT NULL,
      message TEXT NOT NULL,
      received_at BIGINT NOT NULL
    )`,
    'CREATE INDEX list_held_list ON list_held(list, received_at)',
    `CREATE TABLE list_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,
  ],
  // the request-limit counters (`SqlKeyValueStore` of haraka-suite/auth with table `list_kv`), shared by every worker
  [
    `CREATE TABLE list_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      expires_at BIGINT
    )`,
  ],
  // the author's display name, for the admin UI's list; null for posts held before it was kept
  ['ALTER TABLE list_held ADD COLUMN sender_name TEXT'],
]

/**
 * `active`: gets posts (also a directory member's row after a re-subscribe); `unsubscribed` and `disabled` (too many
 * hard bounces) override directory membership, so a directory member can leave a list too.
 */
export type SubscriberStatus = 'active' | 'unsubscribed' | 'disabled'

export interface Subscriber {
  readonly address: string
  readonly status: SubscriberStatus
  readonly bounces: number
  readonly lastBounceAt: number | null
  readonly updatedAt: number
}

export type ConfirmAction = 'subscribe' | 'unsubscribe'

export interface HeldPost {
  readonly id: string
  readonly list: PrincipalId
  /** The author's address (From). */
  readonly sender: string
  /** The author's display name; null for a post held before it was kept, or without one. */
  readonly senderName: string | null
  readonly subject: string
  readonly size: number
  readonly receivedAt: number
}

export interface HeldMessage extends HeldPost {
  readonly mailFrom: string
  readonly remoteIp: string | null
  readonly bytes: Uint8Array
}

const num = (v: unknown) => Number(v)

const subscriberOf = (r: SqlRow): Subscriber => ({
  address: String(r.address),
  status: String(r.status) as SubscriberStatus,
  bounces: num(r.bounces),
  lastBounceAt: r.last_bounce_at === null ? null : num(r.last_bounce_at),
  updatedAt: num(r.updated_at),
})

const heldOf = (r: SqlRow): HeldPost => ({
  id: String(r.id),
  list: String(r.list) as PrincipalId,
  sender: String(r.sender),
  senderName: r.sender_name === null || r.sender_name === undefined ? null : String(r.sender_name),
  subject: String(r.subject),
  size: num(r.size),
  receivedAt: num(r.received_at),
})

const heldMessage = (r: SqlRow): HeldMessage => ({
  ...heldOf(r),
  mailFrom: String(r.mail_from),
  remoteIp: r.remote_ip === null ? null : String(r.remote_ip),
  bytes: Buffer.from(String(r.message), 'base64'),
})

export async function migrateLists(db: SqlDb, signal?: Cancellable): Promise<void> {
  await db.transaction(async (tx) => {
    if (tx.dialect === 'postgres')
      await tx.all("SELECT pg_advisory_xact_lock(hashtextextended('haraka-lists:' || current_schema(), 0))")
    await tx.run('CREATE TABLE IF NOT EXISTS list_schema_version (version INTEGER NOT NULL)')
    const rows = await tx.all('SELECT version FROM list_schema_version')
    const from = rows.length ? num(rows[0]?.version) : 0
    if (from > MIGRATIONS.length) throw new Error(`lists schema v${from} is newer than this build`)
    for (const step of MIGRATIONS.slice(from)) for (const statement of step) await tx.run(statement)
    if (from === 0) await tx.run('INSERT INTO list_schema_version (version) VALUES ($1)', [MIGRATIONS.length])
    else await tx.run('UPDATE list_schema_version SET version = $1', [MIGRATIONS.length])
  }, signal)
}

/** Told after a subscriber's status changed or it was removed (`ListArchive.subscriber`). */
export type SubscriberListener = (list: PrincipalId, address: string, signal?: Cancellable) => Promise<void>

/** Mailing list state on a `SqlDb`: settings, subscribers, pending confirmations, held posts. Addresses lower-case. */
export class ListStore {
  readonly #db: SqlDb
  readonly #now: () => number
  readonly #changed: SubscriberListener

  constructor(db: SqlDb, now: () => number = Date.now, changed: SubscriberListener = async () => {}) {
    this.#db = db
    this.#now = now
    this.#changed = changed
  }

  async settings(list: PrincipalId, signal?: Cancellable): Promise<ListSettings | null> {
    const rows = await this.#db.all('SELECT settings FROM list_settings WHERE list = $1', [list], signal)
    return rows[0] ? { ...listSettingsDefaults(list), ...JSON.parse(String(rows[0].settings)), list } : null
  }

  async lists(signal?: Cancellable): Promise<ListSettings[]> {
    const rows = await this.#db.all('SELECT list, settings FROM list_settings ORDER BY list', [], signal)
    return rows.map((r) => ({
      ...listSettingsDefaults(String(r.list) as PrincipalId),
      ...JSON.parse(String(r.settings)),
    }))
  }

  async putSettings(s: ListSettings, signal?: Cancellable): Promise<void> {
    const { list, ...rest } = s
    await this.#db.run(
      `INSERT INTO list_settings (list, settings, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (list) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`,
      [list, JSON.stringify(rest), this.#now()],
      signal,
    )
  }

  /** Forgets the list: its settings, subscribers, confirmations and held posts. */
  async deleteList(list: PrincipalId, signal?: Cancellable): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      for (const table of ['list_subscribers', 'list_confirmations', 'list_held'])
        await tx.run(`DELETE FROM ${table} WHERE list = $1`, [list])
      return (await tx.run('DELETE FROM list_settings WHERE list = $1', [list])) > 0
    }, signal)
  }

  async subscribers(list: PrincipalId, signal?: Cancellable): Promise<Subscriber[]> {
    const rows = await this.#db.all('SELECT * FROM list_subscribers WHERE list = $1 ORDER BY address', [list], signal)
    return rows.map(subscriberOf)
  }

  /** Sets a member's status; `active` clears the bounce count. */
  async setStatus(list: PrincipalId, address: string, status: SubscriberStatus, signal?: Cancellable): Promise<void> {
    await this.#db.run(
      `INSERT INTO list_subscribers (list, address, status, bounces, updated_at) VALUES ($1, $2, $3, 0, $4)
       ON CONFLICT (list, address) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at,
         bounces = CASE WHEN excluded.status = 'active' THEN 0 ELSE list_subscribers.bounces END`,
      [list, address.toLowerCase(), status, this.#now()],
      signal,
    )
    await this.#changed(list, address.toLowerCase(), signal)
  }

  async removeSubscriber(list: PrincipalId, address: string, signal?: Cancellable): Promise<boolean> {
    const n = await this.#db.run(
      'DELETE FROM list_subscribers WHERE list = $1 AND address = $2',
      [list, address.toLowerCase()],
      signal,
    )
    if (n > 0) await this.#changed(list, address.toLowerCase(), signal)
    return n > 0
  }

  /**
   * Counts a hard bounce: the count starts over when the last one is older than `windowMs`, and at `limit` the
   * member is disabled. Returns the member as it is now.
   */
  async bounce(
    list: PrincipalId,
    address: string,
    limits: { readonly limit: number; readonly windowMs: number },
    signal?: Cancellable,
  ): Promise<Subscriber> {
    const now = this.#now()
    const a = address.toLowerCase()
    let before: SubscriberStatus | undefined
    const after = await this.#db.transaction(async (tx) => {
      const rows = await tx.all('SELECT * FROM list_subscribers WHERE list = $1 AND address = $2', [list, a])
      const old = rows[0] ? subscriberOf(rows[0]) : null
      before = old?.status
      const fresh = old?.lastBounceAt !== null && old !== null && now - (old.lastBounceAt as number) <= limits.windowMs
      const bounces = (fresh ? (old as Subscriber).bounces : 0) + 1
      const status: SubscriberStatus =
        old && old.status !== 'active' ? old.status : bounces >= limits.limit ? 'disabled' : 'active'
      await tx.run(
        `INSERT INTO list_subscribers (list, address, status, bounces, last_bounce_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (list, address) DO UPDATE SET status = excluded.status, bounces = excluded.bounces,
           last_bounce_at = excluded.last_bounce_at, updated_at = excluded.updated_at`,
        [list, a, status, bounces, now],
      )
      return { address: a, status, bounces, lastBounceAt: now, updatedAt: now }
    }, signal)
    if (after.status === 'disabled' && before !== 'disabled') await this.#changed(list, a, signal)
    return after
  }

  /**
   * A new confirmation token for `action`, or null when one was made for the same list, address and action within
   * `cooldownMs`: a web form or a forged command must not mail-bomb an address with confirmation requests.
   */
  async confirmation(
    list: PrincipalId,
    address: string,
    action: ConfirmAction,
    cooldownMs: number,
    signal?: Cancellable,
  ): Promise<string | null> {
    const now = this.#now()
    const a = address.toLowerCase()
    return this.#db.transaction(async (tx) => {
      const recent = await tx.all(
        'SELECT token FROM list_confirmations WHERE list = $1 AND address = $2 AND action = $3 AND created_at > $4',
        [list, a, action, now - cooldownMs],
      )
      if (recent.length) return null
      await tx.run('DELETE FROM list_confirmations WHERE list = $1 AND address = $2 AND action = $3', [list, a, action])
      const token = randomBytes(16).toString('hex')
      await tx.run(
        'INSERT INTO list_confirmations (token, list, address, action, created_at) VALUES ($1, $2, $3, $4, $5)',
        [token, list, a, action, now],
      )
      return token
    }, signal)
  }

  /** Forgets the list's confirmation requests made at or before `before` (ms): they can no longer be confirmed. */
  async expireConfirmations(list: PrincipalId, before: number, signal?: Cancellable): Promise<void> {
    await this.#db.run('DELETE FROM list_confirmations WHERE list = $1 AND created_at <= $2', [list, before], signal)
  }

  /** What a token younger than `maxAgeMs` would confirm, without spending it; null for an unknown, spent or expired one. */
  async pendingConfirmation(
    token: string,
    maxAgeMs: number,
    signal?: Cancellable,
  ): Promise<{ readonly list: PrincipalId; readonly address: string; readonly action: ConfirmAction } | null> {
    const rows = await this.#db.all('SELECT * FROM list_confirmations WHERE token = $1', [token.toLowerCase()], signal)
    const r = rows[0]
    if (!r || num(r.created_at) <= this.#now() - maxAgeMs) return null
    return {
      list: String(r.list) as PrincipalId,
      address: String(r.address),
      action: String(r.action) as ConfirmAction,
    }
  }

  /** Spends a token younger than `maxAgeMs`; null for an unknown, spent or expired one. */
  async confirm(
    token: string,
    maxAgeMs: number,
    signal?: Cancellable,
  ): Promise<{ readonly list: PrincipalId; readonly address: string; readonly action: ConfirmAction } | null> {
    return this.#db.transaction(async (tx) => {
      const rows = await tx.all('SELECT * FROM list_confirmations WHERE token = $1', [token.toLowerCase()])
      const r = rows[0]
      if (!r) return null
      await tx.run('DELETE FROM list_confirmations WHERE token = $1', [token.toLowerCase()])
      if (num(r.created_at) <= this.#now() - maxAgeMs) return null
      return {
        list: String(r.list) as PrincipalId,
        address: String(r.address),
        action: String(r.action) as ConfirmAction,
      }
    }, signal)
  }

  async hold(post: Omit<HeldMessage, 'id' | 'receivedAt' | 'size'>, signal?: Cancellable): Promise<HeldPost> {
    const id = randomBytes(8).toString('hex')
    const receivedAt = this.#now()
    await this.#db.run(
      `INSERT INTO list_held (id, list, sender, sender_name, subject, mail_from, remote_ip, size, message, received_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        post.list,
        post.sender,
        post.senderName,
        post.subject,
        post.mailFrom,
        post.remoteIp,
        post.bytes.byteLength,
        Buffer.from(post.bytes).toString('base64'),
        receivedAt,
      ],
      signal,
    )
    const { list, sender, senderName, subject } = post
    return { id, list, sender, senderName, subject, size: post.bytes.byteLength, receivedAt }
  }

  /** Newest first. */
  async held(list: PrincipalId, signal?: Cancellable): Promise<HeldPost[]> {
    const rows = await this.#db.all(
      'SELECT id, list, sender, sender_name, subject, size, received_at FROM list_held WHERE list = $1 ORDER BY received_at DESC, id DESC',
      [list],
      signal,
    )
    return rows.map(heldOf)
  }

  async heldIn(list: PrincipalId, signal?: Cancellable): Promise<number> {
    const rows = await this.#db.all('SELECT COUNT(*) AS n FROM list_held WHERE list = $1', [list], signal)
    return num(rows[0]?.n ?? 0)
  }

  /** Drops the list's posts held since `before` (ms) or longer, undecided. */
  async expireHeld(list: PrincipalId, before: number, signal?: Cancellable): Promise<void> {
    await this.#db.run('DELETE FROM list_held WHERE list = $1 AND received_at <= $2', [list, before], signal)
  }

  /** The held posts of each list that has any, by list: the admin UI's list of lists and to-do counts, in one query. */
  async heldCounts(signal?: Cancellable): Promise<Map<PrincipalId, number>> {
    const rows = await this.#db.all('SELECT list, COUNT(*) AS n FROM list_held GROUP BY list', [], signal)
    return new Map(rows.map((r) => [String(r.list) as PrincipalId, num(r.n)]))
  }

  /** A held post with its message, for the admin UI to show; it stays held. */
  async getHeld(list: PrincipalId, id: string, signal?: Cancellable): Promise<HeldMessage | null> {
    const rows = await this.#db.all('SELECT * FROM list_held WHERE id = $1 AND list = $2', [id, list], signal)
    return rows[0] ? heldMessage(rows[0]) : null
  }

  /** Removes a held post and returns it, once: two moderators deciding at the same time cannot both send it. */
  async takeHeld(list: PrincipalId, id: string, signal?: Cancellable): Promise<HeldMessage | null> {
    return this.#db.transaction(async (tx) => {
      const rows = await tx.all('SELECT * FROM list_held WHERE id = $1 AND list = $2', [id, list])
      const r = rows[0]
      if (!r) return null
      await tx.run('DELETE FROM list_held WHERE id = $1', [id])
      return heldMessage(r)
    }, signal)
  }

  /** The HMAC secret of the list tokens, made on first use. */
  async secret(signal?: Cancellable): Promise<string> {
    const fresh = randomBytes(32).toString('hex')
    await this.#db.run(
      "INSERT INTO list_meta (key, value) VALUES ('secret', $1) ON CONFLICT (key) DO NOTHING",
      [fresh],
      signal,
    )
    const rows = await this.#db.all("SELECT value FROM list_meta WHERE key = 'secret'", [], signal)
    return String(rows[0]?.value)
  }
}
