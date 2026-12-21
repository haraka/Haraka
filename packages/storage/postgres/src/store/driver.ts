import { randomBytes } from 'node:crypto'
import type { AccountId, BlobId, MailboxId, MessageId, Modseq, ThreadId, Uid, UidValidity } from 'haraka/core'
import {
  type AccountDriver,
  type AclEntry,
  changeSeenAs,
  ancestorNames,
  applyFlagChange,
  type Change,
  type ChangesResult,
  type CopyResult,
  DELIMITER,
  EMPTY_UID_SET,
  type Flag,
  hasFlag,
  hasUid,
  isPrivate,
  isWithin,
  type MailboxInfo,
  type FilesDriver,
  type GroupwareDriver,
  type MailStoreDriver,
  matchesQuery,
  metadataName,
  type MessageRow,
  type MetaField,
  metaOf,
  needsIndex,
  queryKeys,
  type NewMessage,
  normalizeFlags,
  normalizeMailboxName,
  overlaySeen,
  readableBy,
  readsUserState,
  type SearchQuery,
  type ShareIndexDriver,
  type SpecialUse,
  sameFlags,
  StoreError,
  sortRows,
  type UidSet,
  uidSet,
  type UserScope,
  type UserSeenRow,
  userScope,
  type VerifyReport,
  withoutSeen,
} from 'haraka-suite/store'
import pg from 'pg'
import { postgresFilesDriver } from './files.ts'
import { postgresGroupwareDriver } from './groupware.ts'
import { postgresShareIndex } from './share-index.ts'
import { compileQuery, inSet, SQL_QUERY_KEYS } from './query.ts'
import { MIGRATIONS, migrateSchema, SCHEMA_VERSION, SERVER_METADATA } from './schema.ts'
import { type Db, ignore, query, row, rows, transaction, toJsonb, types } from './sql.ts'

const MAX_UID = 0xffff_ffff
const INDEX_FIELDS: readonly MetaField[] = ['envelope', 'bodyStructure', 'preview', 'sort', 'thread', 'index']

export interface PostgresDriverOptions {
  readonly connectionString?: string
  /** Passed to `pg.Pool`; `types` and the `search_path` option are the driver's. */
  readonly pool?: pg.PoolConfig
  /** The schema the tables live in: lower case, no quoting needed. */
  readonly schema?: string
  /** Rows per statement: the 5 ms step rule (05 §8.3). */
  readonly pageSize?: number
  /** Attempts after a serialization failure or deadlock (40001/40P01). */
  readonly retries?: number
  /** Wall clock, ms. */
  readonly now?: () => number
  /** Opaque EMAILID/THREADID source; random by default so restored ids never collide with new ones. */
  readonly newId?: (kind: 'email' | 'thread') => string
}

interface MailboxRow {
  readonly id: bigint
  readonly name: string
  readonly special_use: SpecialUse[]
  readonly uid_validity: bigint
  readonly uid_next: bigint
  readonly highest_modseq: bigint
  readonly modseq: bigint
  readonly sort_order: number
}

interface InfoRow extends MailboxRow {
  readonly parent: bigint | null
  readonly subscribed: boolean
}

interface StoredRow {
  readonly uid: bigint
  readonly email_id: string
  readonly thread_id: string
  readonly blob: string
  readonly size: bigint
  readonly internal_date: number
  readonly save_date: number | null
  readonly flags: Flag[]
  readonly modseq: bigint
  readonly index?: MessageRow['index']
}

/** A message to insert, in column order. */
interface Insert {
  readonly uid: number
  readonly emailId: MessageId
  readonly threadId: ThreadId
  readonly blob: BlobId
  readonly size: number
  readonly internalDate: number
  readonly sentDate: number
  readonly flags: Flag[]
  readonly index: NonNullable<MessageRow['index']>
  readonly delivered?: boolean
}

const MB = 'mb.id, mb.name, mb.special_use, mb.uid_validity, mb.uid_next, mb.highest_modseq, mb.modseq, mb.sort_order'
const INFO = `${MB}, (SELECT p.id FROM mailboxes p WHERE p.aid = mb.aid AND p.name = substring(mb.name from '^(.*)/[^/]*$')) AS parent,
  EXISTS (SELECT 1 FROM subscriptions s WHERE s.aid = mb.aid AND s.name = mb.name) AS subscribed`
const ROW = 'm.uid, m.email_id, m.thread_id, m.blob, m.size, m.internal_date, m.save_date, m.flags, m.modseq'

const randomId = (kind: 'email' | 'thread') => `${kind === 'email' ? 'M' : 'T'}${randomBytes(9).toString('base64url')}`
const noMailbox = (id: string) => new StoreError('STORE_NO_MAILBOX', `mailbox ${id} does not exist`)
/** Mailbox ids are decimal; anything else names no mailbox (and must not reach a bigint cast). */
const mailboxKey = (id: MailboxId | string) => (/^[1-9]\d{0,17}$/.test(id) ? id : '0')
/** JS string order (UTF-16 code units), as StoreEngine sorts; SQL collations differ. */
const nameOrder = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1)
const sum = (xs: readonly number[]) => xs.reduce((n, x) => n + x, 0)
const spaced = (flags: readonly Flag[]) => flags.join(' ')

function toInfo(r: InfoRow): MailboxInfo {
  return {
    id: `${r.id}` as MailboxId,
    name: r.name,
    delimiter: DELIMITER,
    parent: r.parent === null ? null : (`${r.parent}` as MailboxId),
    specialUse: r.special_use,
    subscribed: r.subscribed,
    uidValidity: Number(r.uid_validity) as UidValidity,
    sortOrder: r.sort_order,
    selectable: true,
    modseq: r.modseq,
  }
}

function toRow(mailbox: MailboxId, r: StoredRow): MessageRow {
  return {
    mailbox,
    uid: Number(r.uid),
    emailId: r.email_id as MessageId,
    threadId: r.thread_id as ThreadId,
    blob: r.blob as BlobId,
    size: Number(r.size),
    internalDate: r.internal_date,
    saveDate: r.save_date,
    flags: r.flags,
    modseq: r.modseq,
    ...(r.index ? { index: r.index } : {}),
  }
}

function checkUidSpace(mb: MailboxRow, n: number): void {
  if (Number(mb.uid_next) + n - 1 > MAX_UID) throw new StoreError('STORE_LIMIT', `mailbox ${mb.name} is out of UIDs`)
}

/** The members of `set` that are not in `present` (ascending), as ranges: no expansion of `1:4294967295`. */
function gaps(present: readonly number[], uidNext: number, within?: UidSet): UidSet {
  const out: [Uid, Uid][] = []
  // gaps are separated by present UIDs and `within` ranges by absent ones, so pieces never touch: no merging
  const push = (first: number, last: number) => {
    if (first <= last) out.push([first, last])
  }
  const clip = (first: number, last: number) => {
    if (!within) return push(first, last)
    for (const [a, b] of within.ranges) push(Math.max(a, first), Math.min(b, last))
  }
  let next = 1
  for (const uid of present) {
    clip(next, uid - 1)
    next = uid + 1
  }
  clip(next, uidNext - 1)
  return { ranges: out }
}

/**
 * The 08 §6.1 driver over PostgreSQL, with StoreEngine's semantics in SQL. Every mutating call is one READ COMMITTED
 * transaction that locks the mailbox rows it touches (ascending id), then takes the account row with
 * `UPDATE ... RETURNING modseq`: the account row lock is held to COMMIT, so MODSEQ order is commit order and a
 * CONDSTORE reader never sees a lower MODSEQ appear after a higher one. Readers run one statement or one REPEATABLE
 * READ snapshot. Runs in protocol processes: the I/O is async (08 §6.2).
 */
export interface PostgresDriver extends MailStoreDriver {
  /** Calendars and contacts in the same schema and pool. */
  readonly groupware: GroupwareDriver
  /** The file tree in the same schema and pool. */
  readonly files: FilesDriver
  /** The installation's share index (docs/reference/sharing.md §3), in the same schema and pool. */
  readonly shareIndex: ShareIndexDriver
}

export function createPostgresDriver(opts: PostgresDriverOptions = {}): PostgresDriver {
  const schema = opts.schema ?? 'haraka_store'
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new StoreError('STORE_CANNOT', `invalid schema name ${schema}`)
  const pageSize = opts.pageSize ?? 500
  const retries = opts.retries ?? 5
  const now = opts.now ?? Date.now
  const newId = opts.newId ?? randomId
  const pool: Db = new pg.Pool({
    ...opts.pool,
    connectionString: opts.connectionString ?? opts.pool?.connectionString,
    types,
    options: [opts.pool?.options, `-c search_path=${schema}`].filter(Boolean).join(' '),
  })
  // an idle client whose server went away emits 'error' on the pool; the next checkout reconnects
  pool.on('error', ignore)
  const write = <T>(fn: (tx: pg.PoolClient) => Promise<T>, signal?: AbortSignal) =>
    transaction(pool, { retries }, fn, signal)
  const read = <T>(fn: (tx: pg.PoolClient) => Promise<T>, signal?: AbortSignal) =>
    transaction(pool, { retries, readOnly: true }, fn, signal)

  /** `user`: opened for a sharee (`AccountOpenOptions.perUser`): its own \Seen, subscriptions and /private metadata. */
  function accountDriver(aid: bigint, account: AccountId, user?: UserScope) {
    const seenRows = async (db: Db | pg.PoolClient, mailbox: bigint, uids: readonly number[]) =>
      (
        await rows<{ uid: bigint; seen: boolean; modseq: bigint }>(
          db,
          'SELECT uid, seen, modseq FROM user_seen WHERE aid = $1 AND principal = $2 AND mailbox = $3 AND uid = ANY($4::int8[])',
          [aid, user?.principal, mailbox, uids],
        )
      ).map((r): UserSeenRow => ({ uid: Number(r.uid), seen: r.seen, modseq: r.modseq }))
    /** Rows with the sharee's own \Seen applied (`overlaySeen`); the owner's as they are. */
    const overlay = async <R extends Pick<MessageRow, 'uid' | 'flags' | 'modseq'>>(
      db: Db | pg.PoolClient,
      mailbox: bigint,
      list: R[],
    ) =>
      user?.seen && list.length
        ? overlaySeen(
            list,
            await seenRows(
              db,
              mailbox,
              list.map((r) => r.uid),
            ),
          )
        : list
    const markSeen = (
      tx: pg.PoolClient,
      mailbox: bigint,
      marks: readonly (readonly [number, boolean])[],
      modseq: Modseq,
    ) =>
      tx.query(
        `INSERT INTO user_seen (aid, principal, mailbox, uid, seen, modseq)
         SELECT $1, $2, $3, u.uid, u.seen, $4 FROM unnest($5::int8[], $6::bool[]) AS u(uid, seen)
         ON CONFLICT (aid, principal, mailbox, uid) DO UPDATE SET seen = EXCLUDED.seen, modseq = EXCLUDED.modseq`,
        [aid, user?.principal, mailbox, modseq, marks.map(([u]) => u), marks.map(([, s]) => s)],
      )
    /** A sharee's \Seen leaves the shared flags of a new message for its own row. */
    const split = (m: NewMessage) => (user?.seen ? { ...m, flags: withoutSeen(m.flags) } : m)

    const mailboxRow = async (db: Db | pg.PoolClient, id: MailboxId, lock = '') => {
      const found = await row<MailboxRow>(
        db,
        `SELECT ${MB} FROM mailboxes mb WHERE mb.aid = $1 AND mb.id = $2 ${lock}`,
        [aid, mailboxKey(id)],
      )
      if (!found) throw noMailbox(id)
      return found
    }
    const byName = (tx: pg.PoolClient, name: string, lock = '') =>
      row<MailboxRow>(tx, `SELECT ${MB} FROM mailboxes mb WHERE mb.aid = $1 AND mb.name = $2 ${lock}`, [aid, name])
    const info = async (db: Db | pg.PoolClient, id: bigint | MailboxId) => {
      const found = await row<InfoRow>(db, `SELECT ${INFO} FROM mailboxes mb WHERE mb.aid = $1 AND mb.id = $2`, [
        aid,
        mailboxKey(`${id}`),
      ])
      return toInfo(found as InfoRow)
    }

    /** Takes the account row lock (held to COMMIT) and the next MODSEQ, moving the quota counters (contract 8). */
    const allocate = async (tx: pg.PoolClient, messages = 0, storage = 0): Promise<Modseq> => {
      const r = await row<{ modseq: bigint }>(
        tx,
        'UPDATE accounts SET modseq = modseq + 1, messages = messages + $2, storage = storage + $3 WHERE aid = $1 RETURNING modseq',
        [aid, messages, storage],
      )
      if (!r) throw new StoreError('STORE_NO_MAILBOX', `account ${account} does not exist`)
      return r.modseq
    }

    const addChanges = async (tx: pg.PoolClient, changes: readonly Change[]) => {
      if (!changes.length) return
      await tx.query(
        `INSERT INTO changes (aid, modseq, type, mailbox, entry)
         SELECT $1, c.modseq, c.type, c.mailbox, c.entry
         FROM unnest($2::int8[], $3::text[], $4::int8[], $5::jsonb[]) WITH ORDINALITY AS c(modseq, type, mailbox, entry, ord)
         ORDER BY c.ord`,
        [
          aid,
          changes.map((c) => c.modseq),
          changes.map((c) => c.type),
          changes.map((c) => (c.mailbox === null ? null : mailboxKey(c.mailbox))),
          changes.map(({ modseq: _, ...entry }) => toJsonb(entry)),
        ],
      )
    }

    const insert = async (tx: pg.PoolClient, mb: MailboxRow, list: readonly Insert[], modseq: Modseq) => {
      await tx.query(
        `INSERT INTO messages (aid, mailbox, uid, email_id, thread_id, blob, size, internal_date, save_date, sent_date,
           flags, flags_lower, modseq, index)
         SELECT $1, $2, u.uid, u.email_id, u.thread_id, u.blob, u.size, u.internal_date, $3, u.sent_date,
           string_to_array(u.flags, ' '), string_to_array(u.lower, ' '), $4, u.index
         FROM unnest($5::int8[], $6::text[], $7::text[], $8::text[], $9::int8[], $10::float8[], $11::float8[],
           $12::text[], $13::text[], $14::jsonb[]) AS u(uid, email_id, thread_id, blob, size, internal_date, sent_date,
           flags, lower, index)`,
        [
          aid,
          mb.id,
          now(),
          modseq,
          list.map((m) => m.uid),
          list.map((m) => m.emailId),
          list.map((m) => m.threadId),
          list.map((m) => m.blob),
          list.map((m) => m.size),
          list.map((m) => m.internalDate),
          list.map((m) => m.sentDate),
          list.map((m) => spaced(m.flags)),
          list.map((m) => spaced(m.flags).toLowerCase()),
          list.map((m) => toJsonb(m.index)),
        ],
      )
      await addChanges(
        tx,
        list.map((m) => ({
          type: 'append',
          modseq,
          mailbox: `${mb.id}` as MailboxId,
          uid: m.uid,
          emailId: m.emailId,
          flags: m.flags,
          ...(m.delivered && { delivered: true as const }),
        })),
      )
    }

    const fresh = (m: NewMessage, uid: number): Insert => ({
      uid,
      emailId: m.emailId ?? (newId('email') as MessageId),
      threadId: m.threadId ?? (newId('thread') as ThreadId),
      blob: m.blob,
      size: m.index.size,
      internalDate: m.internalDate,
      sentDate: m.index.sort.date,
      flags: normalizeFlags(m.flags),
      index: m.index,
      delivered: m.delivered,
    })

    const setMailbox = (tx: pg.PoolClient, mb: MailboxRow, set: string, values: readonly unknown[]) =>
      tx.query(`UPDATE mailboxes SET ${set} WHERE aid = $1 AND id = $2`, [aid, mb.id, ...values])

    /** Messages of `mailbox` within `set` (null = all), ascending; `where` adds a condition over `m`. */
    const selectIn = <R>(
      db: Db | pg.PoolClient,
      mailbox: bigint,
      set: UidSet | null,
      cols: string,
      where = 'true',
      page?: { readonly after: number; readonly limit: number },
    ) => {
      const params: unknown[] = [aid, mailbox]
      const param = (v: unknown) => {
        params.push(v)
        return `$${params.length}`
      }
      const range = set ? inSet(set, param) : 'true'
      const paged = page
        ? `AND m.uid > ${param(page.after)} ORDER BY m.uid LIMIT ${param(page.limit)}`
        : 'ORDER BY m.uid'
      return rows<R>(
        db,
        `SELECT ${cols} FROM messages m WHERE m.aid = $1 AND m.mailbox = $2 AND ${range} AND ${where} ${paged}`,
        params,
      )
    }

    const removeRows = async (
      tx: pg.PoolClient,
      mb: MailboxRow,
      uids: readonly bigint[],
      modseq: Modseq,
    ): Promise<void> => {
      const gone = (
        await tx.query<{ uid: bigint; email_id: string }>(
          'DELETE FROM messages WHERE aid = $1 AND mailbox = $2 AND uid = ANY($3::int8[]) RETURNING uid, email_id',
          [aid, mb.id, uids],
        )
      ).rows.toSorted((a, b) => Number(a.uid) - Number(b.uid))
      await addChanges(tx, [
        {
          type: 'expunge',
          modseq,
          mailbox: `${mb.id}` as MailboxId,
          uids: uidSet(gone.map((r) => Number(r.uid))),
          emailIds: gone.map((r) => r.email_id as MessageId),
        },
      ])
    }

    /** COPY/MOVE of locked mailboxes; a MOVE logs the expunge first, as StoreEngine does. */
    const copyRows = async (
      tx: pg.PoolClient,
      src: MailboxRow,
      dst: MailboxRow,
      found: readonly { uid: bigint; email_id: string; flags: Flag[]; size: bigint }[],
      move: boolean,
    ): Promise<CopyResult> => {
      checkUidSpace(dst, found.length)
      const size = sum(found.map((r) => Number(r.size)))
      const modseq = move ? await allocate(tx) : await allocate(tx, found.length, size)
      const next = Number(dst.uid_next)
      const mapping = found.map((r, i) => [Number(r.uid), next + i] as const)
      if (move) {
        const moved = found.toSorted((a, b) => Number(a.uid) - Number(b.uid))
        await addChanges(tx, [
          {
            type: 'expunge',
            modseq,
            mailbox: `${src.id}` as MailboxId,
            uids: uidSet(moved.map((r) => Number(r.uid))),
            emailIds: moved.map((r) => r.email_id as MessageId),
          },
        ])
      }
      await tx.query(
        `INSERT INTO messages (aid, mailbox, uid, email_id, thread_id, blob, size, internal_date, save_date, sent_date,
           flags, flags_lower, modseq, index)
         SELECT m.aid, $3, u.dst, m.email_id, m.thread_id, m.blob, m.size, m.internal_date, $4, m.sent_date, m.flags,
           m.flags_lower, $5, m.index
         FROM messages m JOIN unnest($6::int8[], $7::int8[]) AS u(src, dst) ON m.uid = u.src
         WHERE m.aid = $1 AND m.mailbox = $2`,
        [aid, src.id, dst.id, now(), modseq, mapping.map(([s]) => s), mapping.map(([, d]) => d)],
      )
      // every sharee's own \Seen travels with the message
      await tx.query(
        `INSERT INTO user_seen (aid, principal, mailbox, uid, seen, modseq)
         SELECT s.aid, s.principal, $3, u.dst, s.seen, $4
         FROM user_seen s JOIN unnest($5::int8[], $6::int8[]) AS u(src, dst) ON s.uid = u.src
         WHERE s.aid = $1 AND s.mailbox = $2`,
        [aid, src.id, dst.id, modseq, mapping.map(([s]) => s), mapping.map(([, d]) => d)],
      )
      if (move) {
        await tx.query('DELETE FROM messages WHERE aid = $1 AND mailbox = $2 AND uid = ANY($3::int8[])', [
          aid,
          src.id,
          found.map((r) => r.uid),
        ])
        await setMailbox(tx, src, 'highest_modseq = $3', [modseq])
      }
      await addChanges(
        tx,
        found.map((r, i) => ({
          type: 'append',
          modseq,
          mailbox: `${dst.id}` as MailboxId,
          uid: next + i,
          emailId: r.email_id as MessageId,
          flags: r.flags,
        })),
      )
      await setMailbox(tx, dst, 'uid_next = uid_next + $3, highest_modseq = $4', [found.length, modseq])
      return { uidValidity: Number(dst.uid_validity) as UidValidity, mapping, modseq }
    }

    const create = async (tx: pg.PoolClient, name: string, specialUse: readonly SpecialUse[]): Promise<MailboxRow> => {
      const r = await row<{ modseq: bigint; uid_validity: bigint; id: bigint }>(
        tx,
        `UPDATE accounts SET modseq = modseq + 1, uid_validity = GREATEST(uid_validity + 1, $2),
           next_mailbox = next_mailbox + 1 WHERE aid = $1 RETURNING modseq, uid_validity, next_mailbox - 1 AS id`,
        [aid, Math.floor(now() / 1000)],
      )
      if (!r) throw new StoreError('STORE_NO_MAILBOX', `account ${account} does not exist`)
      if (r.uid_validity > MAX_UID) throw new StoreError('STORE_LIMIT', 'UIDVALIDITY space exhausted')
      const mb: MailboxRow = {
        id: r.id,
        name,
        special_use: [...specialUse],
        uid_validity: r.uid_validity,
        uid_next: 1n,
        highest_modseq: r.modseq,
        modseq: r.modseq,
        sort_order: 0,
      }
      await tx.query(
        `INSERT INTO mailboxes (aid, id, name, special_use, uid_validity, uid_next, highest_modseq, modseq, sort_order)
         VALUES ($1, $2, $3, $4, $5, 1, $6, $6, 0)`,
        [aid, mb.id, name, mb.special_use, mb.uid_validity, mb.modseq],
      )
      await addChanges(tx, [{ type: 'mailbox-create', modseq: mb.modseq, mailbox: `${mb.id}` as MailboxId, name }])
      return mb
    }

    /** Parents are created, or share-locked so a concurrent DELETE cannot orphan the new child. */
    const ensureParents = async (tx: pg.PoolClient, name: string) => {
      for (const parent of ancestorNames(name))
        if (!(await byName(tx, parent, 'FOR SHARE'))) await create(tx, parent, [])
    }

    const subscribed = async (tx: pg.PoolClient, name: string, on: boolean) => {
      const mb = await byName(tx, name, 'FOR UPDATE')
      if (!mb) return
      const modseq = await allocate(tx)
      await setMailbox(tx, mb, 'modseq = $3', [modseq])
      await addChanges(tx, [{ type: 'mailbox-update', modseq, mailbox: `${mb.id}` as MailboxId, subscribed: on }])
    }

    const subscriptionNames = async (signal?: AbortSignal) =>
      (user
        ? await query<{ name: string }>(
            pool,
            'SELECT name FROM user_subscriptions WHERE aid = $1 AND principal = $2',
            [aid, user.principal],
            signal,
          )
        : await query<{ name: string }>(pool, 'SELECT name FROM subscriptions WHERE aid = $1', [aid], signal)
      ).map((s) => s.name)

    const listMailboxes = async (signal?: AbortSignal) => {
      const all = (await query<InfoRow>(pool, `SELECT ${INFO} FROM mailboxes mb WHERE mb.aid = $1`, [aid], signal)).map(
        toInfo,
      )
      if (!user) return all.toSorted(nameOrder)
      const mine = new Set(await subscriptionNames(signal))
      return all.map((m) => ({ ...m, subscribed: mine.has(m.name) })).toSorted(nameOrder)
    }

    /** The account row; gone when the account was deleted under an open driver. */
    const accountRow = async <R>(db: Db | pg.PoolClient, cols: string, lock = '') => {
      const r = await row<R>(db, `SELECT ${cols} FROM accounts WHERE aid = $1 ${lock}`, [aid])
      if (!r) throw new StoreError('STORE_NO_MAILBOX', `account ${account} does not exist`)
      return r
    }

    const queryPages = async function* (mailbox: MailboxId, q: SearchQuery, signal?: AbortSignal) {
      const mb = await mailboxRow(pool, mailbox)
      const withIndex = needsIndex(q)
      const semantic = queryKeys(q).has('semantic')
      let after = 0
      for (;;) {
        signal?.throwIfAborted()
        const params: unknown[] = [aid, mb.id]
        const t = now()
        // matchesQuery throws on `semantic` for any row it sees, so every row must be seen: no SQL prefilter; the
        // \Seen and MODSEQ columns are the owner's, which a sharee's own rows override
        const c =
          semantic || (user?.seen && readsUserState(q)) ? { sql: 'true', exact: false } : compileQuery(q, params, t)
        const cols = c.exact ? 'm.uid, m.email_id' : `${ROW}${withIndex ? ', m.index' : ''}`
        params.push(after, pageSize)
        const found = await rows<StoredRow>(
          pool,
          `SELECT ${cols} FROM messages m WHERE m.aid = $1 AND m.mailbox = $2 AND ${c.sql}
           AND m.uid > $${params.length - 1} ORDER BY m.uid LIMIT $${params.length}`,
          params,
        )
        const matched = c.exact
          ? found
          : (
              await overlay(
                pool,
                mb.id,
                found.map((r) => ({ ...toRow(mailbox, r), stored: r })),
              )
            )
              .filter((r) => matchesQuery(q, r, t))
              .map((r) => r.stored)
        if (matched.length) yield matched
        if (found.length < pageSize) return
        after = Number((found.at(-1) as StoredRow).uid)
      }
    }

    /** The change log as the owner's driver reads it; `changesSince` filters it for a sharee. */
    const changesSince = (since: Modseq, limit: number, signal?: AbortSignal): Promise<ChangesResult> =>
      read(async (tx) => {
        const acc = await accountRow<{ modseq: bigint; trimmed_below: bigint }>(tx, 'modseq, trimmed_below')
        const oldest = acc.trimmed_below - 1n
        if (since < oldest) return { status: 'expired', oldest, highest: acc.modseq }
        const changes = (until: Modseq, n: number | null) =>
          rows<{ modseq: bigint; entry: Omit<Change, 'modseq'> }>(
            tx,
            `SELECT modseq, entry FROM changes WHERE aid = $1 AND modseq > $2 AND modseq <= $3 ORDER BY modseq, seq
               LIMIT $4`,
            [aid, since, until, n],
          ).then((list) => list.map((c) => ({ ...c.entry, modseq: c.modseq }) as Change))
        const page = await changes(acc.modseq, limit + 1)
        if (page.length <= limit) return { status: 'ok', changes: page, highest: acc.modseq, more: false }
        const boundary = (page[limit] as Change).modseq
        let list = page.slice(0, limit).filter((c) => c.modseq < boundary)
        // one commit larger than `limit`: return it whole
        if (!list.length) list = await changes(boundary, null)
        return { status: 'ok', changes: list, highest: (list.at(-1) as Change).modseq, more: true }
      }, signal)

    const driver: AccountDriver = {
      account,
      mailboxes: listMailboxes,
      async status(mailbox, signal) {
        const [s] = await query<
          MailboxRow & {
            n: bigint
            unseen: bigint
            first_unseen: bigint | null
            deleted: bigint
            size: bigint
            keywords: string[] | null
          }
        >(
          pool,
          `SELECT ${MB}, c.n, c.unseen, c.first_unseen, c.deleted, c.size, k.keywords FROM mailboxes mb
           CROSS JOIN LATERAL (SELECT count(*) AS n,
               count(*) FILTER (WHERE NOT '\\seen' = ANY(m.flags_lower)) AS unseen,
               min(m.uid) FILTER (WHERE NOT '\\seen' = ANY(m.flags_lower)) AS first_unseen,
               count(*) FILTER (WHERE '\\deleted' = ANY(m.flags_lower)) AS deleted,
               COALESCE(sum(m.size), 0)::int8 AS size
             FROM messages m WHERE m.aid = mb.aid AND m.mailbox = mb.id) c
           CROSS JOIN LATERAL (SELECT array_agg(d.flag ORDER BY d.uid, d.ord) AS keywords FROM (
               SELECT DISTINCT ON (f.low) f.flag, m.uid, f.ord
               FROM messages m, unnest(m.flags, m.flags_lower) WITH ORDINALITY AS f(flag, low, ord)
               WHERE m.aid = mb.aid AND m.mailbox = mb.id AND left(f.flag, 1) <> '\\'
               ORDER BY f.low, m.uid, f.ord) d) k
           WHERE mb.aid = $1 AND mb.id = $2`,
          [aid, mailboxKey(mailbox)],
          signal,
        )
        if (!s) throw noMailbox(mailbox)
        if (user?.seen) {
          const own = (await row<{ unseen: bigint; first: bigint | null }>(
            pool,
            `SELECT count(*) AS unseen, min(m.uid) AS first FROM messages m WHERE m.aid = $1 AND m.mailbox = $2
             AND NOT EXISTS (SELECT 1 FROM user_seen u WHERE u.aid = m.aid AND u.principal = $3
               AND u.mailbox = m.mailbox AND u.uid = m.uid AND u.seen)`,
            [aid, s.id, user.principal],
          )) as { unseen: bigint; first: bigint | null }
          Object.assign(s, { unseen: own.unseen, first_unseen: own.first })
        }
        return {
          id: mailbox,
          uidValidity: Number(s.uid_validity) as UidValidity,
          uidNext: Number(s.uid_next),
          highestModseq: s.highest_modseq,
          messages: Number(s.n),
          unseen: Number(s.unseen),
          firstUnseen: s.first_unseen === null ? null : Number(s.first_unseen),
          size: Number(s.size),
          deleted: Number(s.deleted),
          appendLimit: null,
          keywords: s.keywords ?? [],
        }
      },
      async uids(mailbox, signal) {
        const [r] = await query<{ uids: number[] | null }>(
          pool,
          `SELECT (SELECT array_agg(m.uid::float8 ORDER BY m.uid) FROM messages m WHERE m.aid = mb.aid AND m.mailbox = mb.id)
             AS uids FROM mailboxes mb WHERE mb.aid = $1 AND mb.id = $2`,
          [aid, mailboxKey(mailbox)],
          signal,
        )
        if (!r) throw noMailbox(mailbox)
        return Uint32Array.from(r.uids ?? [])
      },
      async *meta(mailbox, uids, fields, signal) {
        const mb = await mailboxRow(pool, mailbox)
        const want = new Set(fields)
        const cols = `${ROW}${INDEX_FIELDS.some((f) => want.has(f)) ? ', m.index' : ''}`
        let after = 0
        for (;;) {
          signal?.throwIfAborted()
          const page = await selectIn<StoredRow>(pool, mb.id, uids, cols, 'true', { after, limit: pageSize })
          if (page.length)
            yield (
              await overlay(
                pool,
                mb.id,
                page.map((r) => toRow(mailbox, r)),
              )
            ).map((r) => metaOf(r, want))
          if (page.length < pageSize) return
          after = Number((page.at(-1) as StoredRow).uid)
        }
      },
      async *changedUids(mailbox, since, signal) {
        const mb = await mailboxRow(pool, mailbox)
        let after = 0
        for (;;) {
          signal?.throwIfAborted()
          const page = await query<{ uid: bigint }>(
            pool,
            user?.seen
              ? `SELECT uid FROM (SELECT m.uid FROM messages m WHERE m.aid = $1 AND m.mailbox = $2 AND m.modseq > $3
                   UNION SELECT u.uid FROM user_seen u WHERE u.aid = $1 AND u.mailbox = $2 AND u.modseq > $3
                   AND u.principal = $6) x WHERE uid > $4 ORDER BY uid LIMIT $5`
              : `SELECT m.uid FROM messages m WHERE m.aid = $1 AND m.mailbox = $2 AND m.modseq > $3 AND m.uid > $4
                 ORDER BY m.uid LIMIT $5`,
            [aid, mb.id, since, after, pageSize, ...(user?.seen ? [user.principal] : [])],
          )
          if (page.length) yield page.map((r) => Number(r.uid))
          if (page.length < pageSize) return
          after = Number((page.at(-1) as { uid: bigint }).uid)
        }
      },
      vanished: (mailbox, since, within, signal) =>
        read(async (tx) => {
          const mb = await mailboxRow(tx, mailbox)
          const acc = await accountRow<{ trimmed_below: bigint }>(tx, 'trimmed_below')
          if (since < acc.trimmed_below - 1n) {
            // tombstones are gone: RFC 7162 §3.2.5.1 lets the server report every UID that does not exist (a superset)
            const present = await rows<{ uid: bigint }>(
              tx,
              'SELECT uid FROM messages WHERE aid = $1 AND mailbox = $2 ORDER BY uid',
              [aid, mb.id],
            )
            return gaps(
              present.map((r) => Number(r.uid)),
              Number(mb.uid_next),
              within,
            )
          }
          const entries = await rows<{ entry: { uids: UidSet } }>(
            tx,
            `SELECT entry FROM changes WHERE aid = $1 AND mailbox = $2 AND type = 'expunge' AND modseq > $3`,
            [aid, mb.id, since],
          )
          const gone: Uid[] = []
          for (const { entry } of entries)
            for (const [first, last] of entry.uids.ranges) for (let u = first; u <= last; u++) gone.push(u)
          return uidSet(within ? gone.filter((u) => hasUid(within, u)) : gone)
        }, signal),
      append: (mailbox, messages, signal) =>
        write(async (tx) => {
          const mb = await mailboxRow(tx, mailbox, 'FOR UPDATE')
          checkUidSpace(mb, messages.length)
          for (const m of messages) {
            normalizeFlags(m.flags)
            if (!Number.isFinite(m.internalDate)) throw new StoreError('STORE_CANNOT', 'invalid internal date')
          }
          const modseq = await allocate(tx, messages.length, sum(messages.map((m) => m.index.size)))
          const list = messages.map((m, i) => fresh(split(m), Number(mb.uid_next) + i))
          await insert(tx, mb, list, modseq)
          const seen = list.filter((_m, i) => user?.seen && hasFlag((messages[i] as NewMessage).flags, '\\Seen'))
          if (seen.length)
            await markSeen(
              tx,
              mb.id,
              seen.map((m) => [m.uid, true] as const),
              modseq,
            )
          await setMailbox(tx, mb, 'uid_next = uid_next + $3, highest_modseq = $4', [messages.length, modseq])
          return { uidValidity: Number(mb.uid_validity) as UidValidity, uids: list.map((m) => m.uid), modseq }
        }, signal),
      setFlags: (mailbox, uids, change, unchangedSince, signal) =>
        write(async (tx) => {
          const mb = await mailboxRow(tx, mailbox, 'FOR UPDATE')
          const found = await selectIn<{ uid: bigint; flags: Flag[]; modseq: bigint }>(
            tx,
            mb.id,
            uids,
            'm.uid, m.flags, m.modseq',
          )
          const stored = found.map((r) => ({ uid: Number(r.uid), flags: r.flags, modseq: r.modseq }))
          const mine = new Map((await overlay(tx, mb.id, stored)).map((r) => [r.uid, r]))
          const failed: Uid[] = []
          const updates: [Uid, Flag[]][] = []
          const own: [Uid, boolean][] = []
          for (const r of stored) {
            const seenAs = mine.get(r.uid) as (typeof stored)[number]
            if (unchangedSince !== null && seenAs.modseq > unchangedSince) {
              failed.push(r.uid)
              continue
            }
            const next = applyFlagChange(seenAs.flags, change)
            // a sharee's \Seen goes to its own row; the owner's stays in the shared flags
            const shared = user?.seen
              ? normalizeFlags([...withoutSeen(next), ...r.flags.filter((f) => f === '\\Seen')])
              : next
            if (!sameFlags(shared, r.flags)) updates.push([r.uid, shared])
            if (user?.seen && hasFlag(next, '\\Seen') !== hasFlag(seenAs.flags, '\\Seen'))
              own.push([r.uid, hasFlag(next, '\\Seen')])
          }
          if (!updates.length && !own.length) return { modified: EMPTY_UID_SET, failed: uidSet(failed), modseq: null }
          const modseq = await allocate(tx)
          if (updates.length) {
            await tx.query(
              `UPDATE messages m SET flags = string_to_array(u.flags, ' '), flags_lower = string_to_array(u.lower, ' '),
                 modseq = $3
               FROM unnest($4::int8[], $5::text[], $6::text[]) AS u(uid, flags, lower)
               WHERE m.aid = $1 AND m.mailbox = $2 AND m.uid = u.uid`,
              [
                aid,
                mb.id,
                modseq,
                updates.map(([u]) => u),
                updates.map(([, f]) => spaced(f)),
                updates.map(([, f]) => spaced(f).toLowerCase()),
              ],
            )
            const first = (updates[0] as [Uid, Flag[]])[1]
            const same = updates.every(([, f]) => sameFlags(f, first))
            const modified = uidSet(updates.map(([uid]) => uid))
            await addChanges(tx, [
              { type: 'flags', modseq, mailbox, uids: modified, ...(same ? { flags: first } : {}) },
            ])
          }
          if (own.length) {
            await markSeen(tx, mb.id, own, modseq)
            const principal = (user as UserScope).principal
            await addChanges(tx, [{ type: 'flags', modseq, mailbox, uids: uidSet(own.map(([u]) => u)), principal }])
          }
          await setMailbox(tx, mb, 'highest_modseq = $3', [modseq])
          return { modified: uidSet([...updates, ...own].map(([uid]) => uid)), failed: uidSet(failed), modseq }
        }, signal),
      copy: (from, uids, to, move, signal) =>
        write(async (tx) => {
          const locked = await rows<MailboxRow>(
            tx,
            `SELECT ${MB} FROM mailboxes mb WHERE mb.aid = $1 AND mb.id = ANY($2::int8[]) ORDER BY mb.id FOR UPDATE`,
            [aid, [mailboxKey(from), mailboxKey(to)]],
          )
          const src = locked.find((r) => `${r.id}` === from)
          if (!src) throw noMailbox(from)
          const dst = locked.find((r) => `${r.id}` === to)
          if (!dst) throw noMailbox(to)
          const found = await selectIn<{ uid: bigint; email_id: string; flags: Flag[]; size: bigint }>(
            tx,
            src.id,
            uids,
            'm.uid, m.email_id, m.flags, m.size',
          )
          if (!found.length) {
            const acc = await accountRow<{ modseq: bigint }>(tx, 'modseq')
            return { uidValidity: Number(dst.uid_validity) as UidValidity, mapping: [], modseq: acc.modseq }
          }
          return copyRows(tx, src, dst, found, move)
        }, signal),
      expunge: (mailbox, uids, signal) =>
        write(async (tx) => {
          const mb = await mailboxRow(tx, mailbox, 'FOR UPDATE')
          const found = await selectIn<{ uid: bigint; size: bigint }>(
            tx,
            mb.id,
            uids,
            'm.uid, m.size',
            `'\\deleted' = ANY(m.flags_lower)`,
          )
          if (!found.length) return { expunged: EMPTY_UID_SET, modseq: null }
          const modseq = await allocate(tx, -found.length, -sum(found.map((r) => Number(r.size))))
          await removeRows(
            tx,
            mb,
            found.map((r) => r.uid),
            modseq,
          )
          await setMailbox(tx, mb, 'highest_modseq = $3', [modseq])
          return { expunged: uidSet(found.map((r) => Number(r.uid))), modseq }
        }, signal),
      replace: (mailbox, old, message, signal) =>
        write(async (tx) => {
          const mb = await mailboxRow(tx, mailbox, 'FOR UPDATE')
          const prev = await row<{ uid: bigint; size: bigint }>(
            tx,
            'SELECT uid, size FROM messages WHERE aid = $1 AND mailbox = $2 AND uid = $3',
            [aid, mb.id, old],
          )
          if (!prev) throw new StoreError('STORE_NO_MESSAGE', `message ${old} does not exist`)
          checkUidSpace(mb, 1)
          normalizeFlags(message.flags)
          const modseq = await allocate(tx, 0, message.index.size - Number(prev.size))
          await removeRows(tx, mb, [prev.uid], modseq)
          const m = fresh(split(message), Number(mb.uid_next))
          await insert(tx, mb, [m], modseq)
          if (user?.seen && hasFlag(message.flags, '\\Seen')) await markSeen(tx, mb.id, [[m.uid, true]], modseq)
          await setMailbox(tx, mb, 'uid_next = uid_next + 1, highest_modseq = $3', [modseq])
          return { uid: m.uid, modseq }
        }, signal),
      async query(mailbox, q, signal) {
        if (mailbox !== null) {
          const found: Uid[] = []
          for await (const page of queryPages(mailbox, q, signal)) for (const r of page) found.push(Number(r.uid))
          return uidSet(found)
        }
        const ids: MessageId[] = []
        for (const mb of await listMailboxes(signal))
          for await (const page of queryPages(mb.id, q, signal)) for (const r of page) ids.push(r.email_id as MessageId)
        return ids
      },
      async sort(mailbox, keys, within, signal) {
        const mb = await mailboxRow(pool, mailbox)
        const found: MessageRow[] = []
        let after = 0
        for (;;) {
          signal?.throwIfAborted()
          const page = await selectIn<{ uid: bigint; sort: NonNullable<MessageRow['index']>['sort'] }>(
            pool,
            mb.id,
            within,
            `m.uid, m.index->'sort' AS sort`,
            'true',
            { after, limit: pageSize },
          )
          for (const r of page) found.push({ uid: Number(r.uid), index: { sort: r.sort } } as unknown as MessageRow)
          if (page.length < pageSize) break
          after = Number((page.at(-1) as { uid: bigint }).uid)
        }
        return Uint32Array.from(sortRows(found, keys))
      },
      createMailbox: (name, o, signal) =>
        write(async (tx) => {
          const norm = normalizeMailboxName(name)
          if (await byName(tx, norm)) throw new StoreError('STORE_EXISTS', `mailbox ${norm} exists`)
          await ensureParents(tx, norm)
          return info(tx, (await create(tx, norm, o.specialUse ?? [])).id)
        }, signal),
      renameMailbox: (mailbox, name, signal) =>
        write(async (tx) => {
          const mb = await mailboxRow(tx, mailbox, 'FOR UPDATE')
          const moved = await rows<{ id: bigint; name: string }>(
            tx,
            `SELECT id, name FROM mailboxes WHERE aid = $1 AND (id = $2 OR starts_with(name, $3)) ORDER BY id FOR UPDATE`,
            [aid, mb.id, mb.name + DELIMITER],
          )
          const to = normalizeMailboxName(name)
          if (await byName(tx, to)) throw new StoreError('STORE_EXISTS', `mailbox ${to} exists`)
          if (isWithin(to, mb.name)) throw new StoreError('STORE_CANNOT', `cannot rename ${mb.name} into itself`)
          await ensureParents(tx, to)
          if (mb.name === 'INBOX') {
            // RFC 9051 §6.3.6: renaming INBOX moves its messages to a new mailbox and leaves INBOX empty; children stay
            const target = await create(tx, to, [])
            const found = await selectIn<{ uid: bigint; email_id: string; flags: Flag[]; size: bigint }>(
              tx,
              mb.id,
              null,
              'm.uid, m.email_id, m.flags, m.size',
            )
            if (found.length) await copyRows(tx, mb, target, found, true)
            return info(tx, target.id)
          }
          const modseq = await allocate(tx)
          await tx.query(
            // SQL counts characters, JS UTF-16 units: the old name's length is taken in SQL
            `UPDATE mailboxes SET name = $3 || substr(name, char_length($4::text) + 1), modseq = $5
             WHERE aid = $1 AND id = ANY($2::int8[])`,
            [aid, moved.map((r) => r.id), to, mb.name, modseq],
          )
          await addChanges(
            tx,
            moved.map((r) => ({
              type: 'mailbox-rename',
              modseq,
              mailbox: `${r.id}` as MailboxId,
              from: r.name,
              to: to + r.name.slice(mb.name.length),
            })),
          )
          return info(tx, mb.id)
        }, signal),
      deleteMailbox: (mailbox, signal) =>
        write(async (tx) => {
          const mb = await mailboxRow(tx, mailbox, 'FOR UPDATE')
          if (mb.name === 'INBOX') throw new StoreError('STORE_CANNOT', 'INBOX cannot be deleted')
          const child = await row(tx, 'SELECT 1 FROM mailboxes WHERE aid = $1 AND starts_with(name, $2) LIMIT 1', [
            aid,
            mb.name + DELIMITER,
          ])
          if (child) throw new StoreError('STORE_CANNOT', `mailbox ${mb.name} has children`)
          const c = (await row<{ n: bigint; size: bigint }>(
            tx,
            'SELECT count(*) AS n, COALESCE(sum(size), 0)::int8 AS size FROM messages WHERE aid = $1 AND mailbox = $2',
            [aid, mb.id],
          )) as { n: bigint; size: bigint }
          const gone = await selectIn<{ uid: bigint; email_id: string }>(tx, mb.id, null, 'm.uid, m.email_id')
          const modseq = await allocate(tx, -Number(c.n), -Number(c.size))
          await tx.query('DELETE FROM mailboxes WHERE aid = $1 AND id = $2', [aid, mb.id])
          await tx.query('DELETE FROM metadata WHERE aid = $1 AND mailbox = $2', [aid, mb.id])
          await tx.query('DELETE FROM user_metadata WHERE aid = $1 AND mailbox = $2', [aid, mb.id])
          await addChanges(tx, [
            {
              type: 'mailbox-delete',
              modseq,
              mailbox,
              uids: uidSet(gone.map((r) => Number(r.uid))),
              emailIds: gone.map((r) => r.email_id as MessageId),
            },
          ])
        }, signal),
      updateMailbox: (mailbox, patch, signal) =>
        write(async (tx) => {
          const mb = await mailboxRow(tx, mailbox, 'FOR UPDATE')
          if (patch.sortOrder !== undefined && !(Number.isSafeInteger(patch.sortOrder) && patch.sortOrder >= 0))
            throw new StoreError('STORE_CANNOT', 'sortOrder must be an unsigned integer')
          const specialUse = patch.specialUse ? [...new Set(patch.specialUse)] : undefined
          const changed = {
            ...(specialUse && specialUse.join(' ') !== mb.special_use.join(' ') ? { specialUse } : {}),
            ...(patch.sortOrder !== undefined && patch.sortOrder !== mb.sort_order
              ? { sortOrder: patch.sortOrder }
              : {}),
          }
          if (!Object.keys(changed).length) return info(tx, mb.id)
          const modseq = await allocate(tx)
          await setMailbox(tx, mb, 'special_use = $3, sort_order = $4, modseq = $5', [
            changed.specialUse ?? mb.special_use,
            changed.sortOrder ?? mb.sort_order,
            modseq,
          ])
          await addChanges(tx, [{ type: 'mailbox-update', modseq, mailbox, ...changed }])
          return info(tx, mb.id)
        }, signal),
      setSubscribed: (name, on, signal) =>
        write(async (tx) => {
          const norm = normalizeMailboxName(name)
          if (user) {
            // per user: logged for that principal only; the mailbox row (shared) is not touched
            const changed = on
              ? await row(tx, 'INSERT INTO user_subscriptions VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1', [
                  aid,
                  user.principal,
                  norm,
                ])
              : await row(
                  tx,
                  'DELETE FROM user_subscriptions WHERE aid = $1 AND principal = $2 AND name = $3 RETURNING 1',
                  [aid, user.principal, norm],
                )
            const mb = changed ? await byName(tx, norm) : undefined
            if (!mb) return
            const modseq = await allocate(tx)
            await addChanges(tx, [
              {
                type: 'mailbox-update',
                modseq,
                mailbox: `${mb.id}` as MailboxId,
                subscribed: on,
                principal: user.principal,
              },
            ])
            return
          }
          const changed = on
            ? await row(tx, 'INSERT INTO subscriptions VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1', [aid, norm])
            : await row(tx, 'DELETE FROM subscriptions WHERE aid = $1 AND name = $2 RETURNING 1', [aid, norm])
          if (changed) await subscribed(tx, norm, on)
        }, signal),
      async subscriptions(signal) {
        return (await subscriptionNames(signal)).toSorted()
      },
      async getAcl(mailbox, signal) {
        signal?.throwIfAborted()
        const mb = await mailboxRow(pool, mailbox)
        return query<AclEntry>(
          pool,
          'SELECT identifier, rights FROM acl WHERE aid = $1 AND mailbox = $2 ORDER BY seq',
          [aid, mb.id],
          signal,
        )
      },
      setAcl: (mailbox, entry, signal) =>
        write(async (tx) => {
          const mb = await mailboxRow(tx, mailbox, 'FOR UPDATE')
          const rights = entry.rights === null ? null : [...new Set(entry.rights)].sort().join('')
          const modseq = await allocate(tx)
          if (rights === null)
            await tx.query('DELETE FROM acl WHERE aid = $1 AND mailbox = $2 AND identifier = $3', [
              aid,
              mb.id,
              entry.identifier,
            ])
          else
            await tx.query(
              `INSERT INTO acl (aid, mailbox, identifier, rights) VALUES ($1, $2, $3, $4)
               ON CONFLICT (aid, mailbox, identifier) DO UPDATE SET rights = EXCLUDED.rights`,
              [aid, mb.id, entry.identifier, rights],
            )
          await setMailbox(tx, mb, 'modseq = $3', [modseq])
          await addChanges(tx, [{ type: 'acl', modseq, mailbox, entry: { identifier: entry.identifier, rights } }])
          return modseq
        }, signal),
      async getMetadata(mailbox, names, o, signal) {
        signal?.throwIfAborted()
        const key = mailbox === null ? SERVER_METADATA : (await mailboxRow(pool, mailbox)).id
        const wanted = names.map(metadataName)
        const under = (name: string, root: string) => {
          if (name === root) return true
          if (o.depth === 0 || !name.startsWith(`${root}/`)) return false
          return o.depth === 'infinity' || !name.slice(root.length + 1).includes('/')
        }
        const stored = await query<{ name: string; value: Buffer }>(
          pool,
          'SELECT name, value FROM metadata WHERE aid = $1 AND mailbox = $2',
          [aid, key],
          signal,
        )
        const all = user
          ? [
              ...stored.filter((e) => !isPrivate(e.name)),
              ...(await query<{ name: string; value: Buffer }>(
                pool,
                'SELECT name, value FROM user_metadata WHERE aid = $1 AND principal = $2 AND mailbox = $3',
                [aid, user.principal, key],
                signal,
              )),
            ]
          : stored
        return all
          .filter((e) => wanted.some((w) => under(e.name, w)))
          .filter((e) => o.maxSize === undefined || e.value.length <= o.maxSize)
          .toSorted(nameOrder)
      },
      setMetadata: (mailbox, entries, signal) =>
        write(async (tx) => {
          const key = mailbox === null ? SERVER_METADATA : (await mailboxRow(tx, mailbox, 'FOR UPDATE')).id
          const named = entries.map((e) => ({ name: metadataName(e.name), value: e.value }))
          const modseq = await allocate(tx)
          for (const e of named) {
            if (user && isPrivate(e.name)) {
              if (e.value === null)
                await tx.query(
                  'DELETE FROM user_metadata WHERE aid = $1 AND principal = $2 AND mailbox = $3 AND name = $4',
                  [aid, user.principal, key, e.name],
                )
              else
                await tx.query(
                  `INSERT INTO user_metadata VALUES ($1, $2, $3, $4, $5)
                   ON CONFLICT (aid, principal, mailbox, name) DO UPDATE SET value = EXCLUDED.value`,
                  [aid, user.principal, key, e.name, Buffer.from(e.value)],
                )
              continue
            }
            if (e.value === null)
              await tx.query('DELETE FROM metadata WHERE aid = $1 AND mailbox = $2 AND name = $3', [aid, key, e.name])
            else
              await tx.query(
                `INSERT INTO metadata VALUES ($1, $2, $3, $4)
                 ON CONFLICT (aid, mailbox, name) DO UPDATE SET value = EXCLUDED.value`,
                [aid, key, e.name, Buffer.from(e.value)],
              )
          }
          await addChanges(
            tx,
            named.map((e) => ({
              type: 'metadata',
              modseq,
              mailbox,
              name: e.name,
              ...(user && isPrivate(e.name) ? { principal: user.principal } : {}),
            })),
          )
          return modseq
        }, signal),
      async quota(signal) {
        signal?.throwIfAborted()
        const q = await accountRow<{ storage: bigint; messages: bigint; boxes: bigint }>(
          pool,
          'storage, messages, (SELECT count(*) FROM mailboxes WHERE aid = $1) AS boxes',
        )
        return [
          {
            name: '',
            resources: new Map([
              ['STORAGE', { usage: Number(q.storage), limit: null }],
              ['MESSAGE', { usage: Number(q.messages), limit: null }],
              ['MAILBOX', { usage: Number(q.boxes), limit: null }],
            ]),
          },
        ]
      },
      changesSince: async (since, limit, signal) => {
        const r = await changesSince(since, limit, signal)
        if (r.status === 'expired') return r
        const mine = r.changes.filter((c) => readableBy(c, user))
        if (!user?.seen) return { ...r, changes: mine }
        const appends = mine.flatMap((c) => (c.type === 'append' ? [c] : []))
        const seenAppends =
          appends.length === 0
            ? []
            : await query<{ mailbox: bigint; uid: bigint }>(
                pool,
                `SELECT u.mailbox, u.uid FROM user_seen u JOIN unnest($3::int8[], $4::int8[]) AS c(mailbox, uid)
                   ON u.mailbox = c.mailbox AND u.uid = c.uid
                 WHERE u.aid = $1 AND u.principal = $2 AND u.seen`,
                [aid, user.principal, appends.map((c) => mailboxKey(c.mailbox)), appends.map((c) => c.uid)],
                signal,
              )
        const seen = new Set(seenAppends.map((s) => `${s.mailbox}/${s.uid}`))
        return {
          ...r,
          changes: mine.map((c) =>
            changeSeenAs(c, c.type === 'append' && seen.has(`${mailboxKey(c.mailbox)}/${c.uid}`)),
          ),
        }
      },
      async highestModseq(signal) {
        signal?.throwIfAborted()
        return (await accountRow<{ modseq: bigint }>(pool, 'modseq')).modseq
      },
      async claimRecent(mailbox, through, signal) {
        // one statement: the row lock orders concurrent claims from every process and node
        const [r] = await query<{ before: bigint }>(
          pool,
          `UPDATE mailboxes m SET recent_uid = GREATEST(old.recent_uid, $3)
           FROM (SELECT recent_uid FROM mailboxes WHERE aid = $1 AND id = $2 FOR UPDATE) old
           WHERE m.aid = $1 AND m.id = $2 RETURNING old.recent_uid AS before`,
          [aid, mailboxKey(mailbox), through],
          signal,
        )
        if (!r) throw noMailbox(mailbox)
        return Number(r.before) as Uid
      },
      trimTombstones: (before, signal) =>
        write(async (tx) => {
          const acc = await accountRow<{ modseq: bigint; trimmed_below: bigint }>(
            tx,
            'modseq, trimmed_below',
            'FOR UPDATE',
          )
          if (before <= acc.trimmed_below) return 0
          const bound = before > acc.modseq + 1n ? acc.modseq + 1n : before
          const n = await tx.query('DELETE FROM changes WHERE aid = $1 AND modseq < $2', [aid, bound])
          await tx.query('UPDATE accounts SET trimmed_below = $2 WHERE aid = $1', [aid, bound])
          return n.rowCount as number
        }, signal),
      async *blobs(signal) {
        let after = ''
        for (;;) {
          const page = await query<{ blob: BlobId }>(
            pool,
            'SELECT DISTINCT blob FROM messages WHERE aid = $1 AND blob > $2 ORDER BY blob LIMIT $3',
            [aid, after, pageSize],
            signal,
          )
          if (page.length) yield page.map((r) => r.blob)
          if (page.length < pageSize) return
          after = (page.at(-1) as { blob: BlobId }).blob
        }
      },
      verify: (signal) => read((tx) => verify(tx, aid, (cols) => accountRow(tx, cols)), signal),
      async close() {},
    }

    /** `MailStoreDriver.createAccount`'s mailboxes, each subscribed (as StoreEngine.init). */
    const init = async (
      tx: pg.PoolClient,
      mailboxes: readonly { name: string; specialUse: readonly SpecialUse[] }[],
    ) => {
      for (const mb of mailboxes) {
        await create(tx, mb.name, mb.specialUse)
        await tx.query('INSERT INTO subscriptions VALUES ($1, $2) ON CONFLICT DO NOTHING', [aid, mb.name])
        await subscribed(tx, mb.name, true)
      }
    }
    return { driver, init }
  }

  return {
    name: 'postgres',
    groupware: postgresGroupwareDriver(pool, { pageSize, retries }),
    files: postgresFilesDriver(pool, { pageSize, retries, now }),
    shareIndex: postgresShareIndex(pool, retries),
    capabilities: { acl: true, metadata: true, queryKeys: SQL_QUERY_KEYS, sortInDriver: true, saveDate: true },
    async open(account, signal, o) {
      const [r] = await query<{ aid: bigint }>(pool, 'SELECT aid FROM accounts WHERE name = $1', [account], signal)
      if (!r) throw new StoreError('STORE_NO_MAILBOX', `account ${account} does not exist`)
      return accountDriver(r.aid, account, userScope(o).user).driver
    },
    async createAccount(account, init, signal) {
      const names = init.mailboxes.map((mb) => normalizeMailboxName(mb.name))
      await write(async (tx) => {
        const r = await row<{ aid: bigint }>(
          tx,
          'INSERT INTO accounts (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING aid',
          [account],
        )
        if (!r) throw new StoreError('STORE_EXISTS', `account ${account} exists`)
        await accountDriver(r.aid, account).init(
          tx,
          init.mailboxes.map((mb, i) => ({ name: names[i] as string, specialUse: mb.specialUse })),
        )
      }, signal)
    },
    async deleteAccount(account, signal) {
      await query(pool, 'DELETE FROM accounts WHERE name = $1', [account], signal)
    },
    async *accounts(signal) {
      let after = ''
      for (;;) {
        const page = await query<{ name: AccountId }>(
          pool,
          'SELECT name FROM accounts WHERE name > $1 ORDER BY name LIMIT $2',
          [after, pageSize],
          signal,
        )
        if (page.length) yield page.map((r) => r.name)
        if (page.length < pageSize) return
        after = (page.at(-1) as { name: AccountId }).name
      }
    },
    migrate: (signal) => migrateSchema(pool, schema, SCHEMA_VERSION, signal),
    close: () => pool.end(),
  }
}

type Problem = VerifyReport['problems'][number]

/** StoreEngine.verify's invariants in SQL, plus what only this schema can get wrong. */
async function verify(tx: pg.PoolClient, aid: bigint, account: <R>(cols: string) => Promise<R>): Promise<VerifyReport> {
  const problems: Problem[] = []
  const acc = await account<{
    modseq: bigint
    uid_validity: bigint
    trimmed_below: bigint
    storage: bigint
    messages: bigint
  }>('modseq, uid_validity, trimmed_below, storage, messages')
  const boxes = await rows<MailboxRow>(tx, `SELECT ${MB} FROM mailboxes mb WHERE mb.aid = $1 ORDER BY mb.id`, [aid])
  const names = new Set(boxes.map((mb) => mb.name))
  const validities = new Set<bigint>()
  for (const mb of boxes) {
    const mailbox = `${mb.id}` as MailboxId
    if (validities.has(mb.uid_validity))
      problems.push({ code: 'uidvalidity-reused', detail: `${mb.uid_validity}`, mailbox })
    validities.add(mb.uid_validity)
    if (mb.uid_validity > acc.uid_validity)
      problems.push({ code: 'uidvalidity-counter', detail: `${mb.uid_validity} > ${acc.uid_validity}`, mailbox })
    if (mb.highest_modseq > acc.modseq || mb.modseq > acc.modseq)
      problems.push({ code: 'modseq-above-account', detail: `${mb.highest_modseq}`, mailbox })
    for (const parent of ancestorNames(mb.name))
      if (!names.has(parent)) problems.push({ code: 'orphan', detail: mb.name, mailbox })
  }
  const bad = await rows<{ mailbox: bigint; uid: bigint; modseq: bigint; above_next: boolean; above_high: boolean }>(
    tx,
    `SELECT m.mailbox, m.uid, m.modseq, m.uid >= mb.uid_next AS above_next, m.modseq > mb.highest_modseq AS above_high
     FROM messages m JOIN mailboxes mb ON mb.aid = m.aid AND mb.id = m.mailbox
     WHERE m.aid = $1 AND (m.uid >= mb.uid_next OR m.modseq > mb.highest_modseq) ORDER BY m.mailbox, m.uid`,
    [aid],
  )
  for (const r of bad) {
    const at = { mailbox: `${r.mailbox}` as MailboxId, uid: Number(r.uid) }
    if (r.above_next) problems.push({ code: 'uid-above-uidnext', detail: `${r.uid}`, ...at })
    if (r.above_high) problems.push({ code: 'modseq-above-mailbox', detail: `${r.modseq}`, ...at })
  }
  const counted = (await row<{ n: bigint; size: bigint }>(
    tx,
    'SELECT count(*) AS n, COALESCE(sum(size), 0)::int8 AS size FROM messages WHERE aid = $1',
    [aid],
  )) as { n: bigint; size: bigint }
  if (counted.n !== acc.messages || counted.size !== acc.storage)
    problems.push({
      code: 'quota-counters',
      detail: `counted ${counted.n} messages/${counted.size} bytes, stored ${acc.messages}/${acc.storage}`,
    })
  const disorder = await rows<{ modseq: bigint; prev: bigint }>(
    tx,
    `SELECT modseq, prev FROM (SELECT modseq, lag(modseq) OVER (ORDER BY seq) AS prev FROM changes WHERE aid = $1) c
     WHERE modseq < prev`,
    [aid],
  )
  for (const c of disorder) problems.push({ code: 'changelog-order', detail: `${c.modseq} after ${c.prev}` })
  const log = (await row<{ lowest: bigint | null; highest: bigint | null }>(
    tx,
    'SELECT min(modseq) AS lowest, max(modseq) AS highest FROM changes WHERE aid = $1',
    [aid],
  )) as { lowest: bigint | null; highest: bigint | null }
  if (log.highest !== null && log.highest > acc.modseq)
    problems.push({ code: 'changelog-above-account', detail: `${log.highest}` })
  if (log.lowest !== null && log.lowest < acc.trimmed_below)
    problems.push({ code: 'changelog-trim', detail: `${log.lowest} below the trim at ${acc.trimmed_below}` })
  const lower = await rows<{ mailbox: bigint; uid: bigint }>(
    tx,
    `SELECT mailbox, uid FROM messages WHERE aid = $1
     AND array_to_string(flags_lower, ' ') <> lower(array_to_string(flags, ' ') COLLATE "C") ORDER BY mailbox, uid`,
    [aid],
  )
  for (const r of lower)
    problems.push({ code: 'flags-lower', detail: `${r.uid}`, mailbox: `${r.mailbox}` as MailboxId, uid: Number(r.uid) })
  const orphans = await rows<{ mailbox: bigint; name: string }>(
    tx,
    `SELECT d.mailbox, d.name FROM metadata d WHERE d.aid = $1 AND d.mailbox <> ${SERVER_METADATA}
     AND NOT EXISTS (SELECT 1 FROM mailboxes mb WHERE mb.aid = d.aid AND mb.id = d.mailbox)`,
    [aid],
  )
  for (const r of orphans)
    problems.push({ code: 'metadata-orphan', detail: r.name, mailbox: `${r.mailbox}` as MailboxId })
  const version = await row<{ version: number }>(tx, 'SELECT version FROM schema_version')
  if (version?.version !== MIGRATIONS.length)
    problems.push({ code: 'schema-version', detail: `schema at ${version?.version}, driver at ${MIGRATIONS.length}` })
  return { ok: problems.length === 0, problems }
}
