import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import type { BlobId, MailboxId, MessageId, Modseq, PrincipalId, ThreadId, Uid } from 'haraka/core'
import type { MessageIndex } from '@haraka/message-index'
import {
  type AccountRow,
  type AclEntry,
  type Change,
  type Flag,
  hasFlag,
  type MailboxCounts,
  type MailboxRow,
  type MessageRow,
  needsBody,
  needsIndex,
  type QueryRow,
  type SearchQuery,
  type SpecialUse,
  type Tables,
  type UserSeenRow,
} from '#store'
import { KEYWORD_ROWS } from './schema.ts'

type Row = Record<string, unknown>

const n = (v: unknown) => Number(v)
const big = (v: unknown) => BigInt(v as bigint)

const MESSAGE_COLUMNS =
  'm.mailbox, m.uid, m.email_id, m.thread_id, m.blob, m.size, m.internal_date, m.save_date, m.flags, m.modseq'
const INDEX_ONLY_JOIN = 'JOIN message_index i ON i.id = m.id'
const INDEX_BODY_JOIN = 'JOIN message_index i ON i.id = m.id JOIN message_body b ON b.id = m.id'
const SEARCH_COLUMNS = 's.subject, s.from_text, s.to_text, s.cc_text, s.bcc_text, s.headers, s.sent_date, s.date_header'
/** Messages one search step examines when SQL prefilters them: about 1-2 ms of `instr` over the text read. */
const HEADER_WINDOW = 2000
const BODY_WINDOW = 250
/** Bounded cache for dynamically shaped search queries. */
const MAX_SEARCH_STMTS = 256
const EMPTY_FLAGS: readonly Flag[] = []
const SEEN_FLAGS: readonly Flag[] = ['\\Seen']
const SEEN_FLAGS_JSON = '["\\\\Seen"]'

function parseFlags(raw: string): readonly Flag[] {
  if (raw === '[]') return EMPTY_FLAGS
  if (raw === SEEN_FLAGS_JSON) return SEEN_FLAGS
  return JSON.parse(raw) as Flag[]
}

interface Prefilter {
  readonly sql: string
  readonly params: readonly SQLInputValue[]
}

function toMailbox(r: Row): MailboxRow {
  return {
    id: r.id as MailboxId,
    name: r.name as string,
    specialUse: JSON.parse(r.special_use as string) as SpecialUse[],
    uidValidity: n(r.uidvalidity),
    uidNext: n(r.uidnext),
    highestModseq: big(r.highest_modseq),
    modseq: big(r.modseq),
    sortOrder: n(r.sort_order),
  }
}

function toMessage(r: Row): MessageRow {
  const row: MessageRow = {
    mailbox: r.mailbox as MailboxId,
    uid: n(r.uid),
    emailId: r.email_id as MessageId,
    threadId: r.thread_id as ThreadId,
    blob: r.blob as BlobId,
    size: n(r.size),
    internalDate: n(r.internal_date),
    saveDate: r.save_date === null ? null : n(r.save_date),
    flags: parseFlags(r.flags as string),
    modseq: big(r.modseq),
  }
  if (r.idx === undefined) return row
  const index = JSON.parse(r.idx as string) as { text: { body: string } }
  if (r.body !== undefined) index.text.body = r.body as string
  return { ...row, index: index as unknown as MessageIndex }
}

function toQueryRow(r: Row): QueryRow {
  const row = toMessage(r)
  if (r.headers === undefined) return row
  let headers: { name: string; value: string }[] | undefined
  const text = {
    subject: r.subject as string,
    from: r.from_text as string,
    to: r.to_text as string,
    cc: r.cc_text as string,
    bcc: r.bcc_text as string,
    get headers() {
      headers ??= JSON.parse(r.headers as string) as { name: string; value: string }[]
      return headers
    },
    // selected only when the query reads it (needsBody)
    body: r.body as string,
  }
  return { ...row, index: { text, sort: { date: n(r.sent_date) }, envelope: { date: r.date_header as string | null } } }
}

/**
 * `lower(column)` folds ASCII only, so it can drive a case-insensitive prefilter only for an ASCII needle. JavaScript
 * also lowercases U+0130 to "i̇" and U+212A to "k", so those are folded too when the needle holds an i or a k.
 */
function folded(column: string, needle: string): string {
  let sql = `lower(${column})`
  if (needle.includes('i')) sql = `replace(${sql}, '\u0130', 'i')`
  if (needle.includes('k')) sql = `replace(${sql}, '\u212A', 'k')`
  return sql
}

const isAscii = (s: string) => !/[^\p{ASCII}]/u.test(s)
/** JSON escapes character by character, so a value holding the needle serializes to a string holding this. */
const inJson = (needle: string) => JSON.stringify(needle).slice(1, -1)

const TEXT_COLUMNS = { subject: 's.subject', from: 's.from_text', to: 's.to_text', cc: 's.cc_text', bcc: 's.bcc_text' }

/** A SQL condition every match of `q` meets, or null when SQL cannot narrow it. */
function prefilter(q: SearchQuery): Prefilter | null {
  if ('op' in q) {
    if (q.op === 'not') return null
    const parts = q.of.map(prefilter)
    const kept = parts.filter((p) => p !== null)
    if (q.op === 'or' ? kept.length < parts.length : !kept.length) return null
    return {
      sql: kept.map((p) => `(${p.sql})`).join(q.op === 'or' ? ' OR ' : ' AND '),
      params: kept.flatMap((p) => p.params),
    }
  }
  if (q.key === 'flag') {
    const column = q.flag === '\\Seen' ? 'm.seen' : q.flag === '\\Deleted' ? 'm.deleted' : null
    return column && { sql: `${column} = ?`, params: [q.present ? 1 : 0] }
  }
  if (q.key !== 'text' && q.key !== 'header') return null
  const needle = q.value.toLowerCase()
  if (!isAscii(needle)) return null
  const has = (column: string, value: string) => ({ sql: `instr(${folded(column, value)}, ?) > 0`, params: [value] })
  if (q.key === 'header') {
    const name = q.name.toLowerCase()
    if (!isAscii(name)) return null
    // the name narrows a presence test; with a value, one pass over the header text is cheaper than two
    return has('s.headers', needle ? inJson(needle) : `"${inJson(name)}"`)
  }
  if (q.field === 'body') return has('b.body', needle)
  if (q.field === 'text') {
    const a = has('b.body', needle)
    const b = has('s.headers', inJson(needle))
    return { sql: `${a.sql} OR ${b.sql}`, params: [...a.params, ...b.params] }
  }
  return has(TEXT_COLUMNS[q.field], needle)
}

const toSeen = (r: Row): UserSeenRow => ({ uid: n(r.uid), seen: n(r.seen) === 1, modseq: big(r.modseq) })

function toChange(r: Row): Change {
  const data = JSON.parse(r.data as string) as object
  return { type: r.type, modseq: big(r.modseq), mailbox: r.mailbox, ...data } as Change
}

/** `Tables` over one account's SQLite file. Synchronous by nature: callers bound each call to one page. */
export class SqliteTables implements Tables {
  db: DatabaseSync
  readonly #stmts = new Map<string, StatementSync>()
  readonly #searchStmts = new Map<string, StatementSync>()
  readonly #maxSearchStmts: number
  #depth = 0

  constructor(db: DatabaseSync, maxSearchStmts = MAX_SEARCH_STMTS) {
    this.db = db
    this.#maxSearchStmts = maxSearchStmts
  }

  #q(sql: string): StatementSync {
    let stmt = this.#stmts.get(sql)
    if (!stmt) {
      stmt = this.db.prepare(sql)
      stmt.setReadBigInts(true)
      this.#stmts.set(sql, stmt)
    }
    return stmt
  }

  #searchStmt(sql: string): StatementSync {
    let stmt = this.#searchStmts.get(sql)
    if (stmt) {
      this.#searchStmts.delete(sql)
      this.#searchStmts.set(sql, stmt)
      return stmt
    }
    if (this.#searchStmts.size >= this.#maxSearchStmts)
      this.#searchStmts.delete(this.#searchStmts.keys().next().value as string)
    stmt = this.db.prepare(sql)
    stmt.setReadBigInts(true)
    this.#searchStmts.set(sql, stmt)
    return stmt
  }

  /** Releases cached statements before closing the database. */
  clearCache(): void {
    this.#stmts.clear()
    this.#searchStmts.clear()
  }

  reconnect(db: DatabaseSync): void {
    this.clearCache()
    this.db = db
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#q(sql).all(...params) as Row[]
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#q(sql).get(...params) as Row | undefined
  }

  #run(sql: string, ...params: SQLInputValue[]): number {
    return n(this.#q(sql).run(...params).changes)
  }

  /** Nested savepoints; outside a transaction the outermost one is the transaction. */
  atomic<T>(fn: () => T): T {
    const name = `sp${this.#depth++}`
    this.db.exec(`SAVEPOINT ${name}`)
    try {
      const result = fn()
      this.db.exec(`RELEASE ${name}`)
      this.#depth--
      return result
    } catch (err) {
      this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`)
      this.#depth--
      throw err
    }
  }

  account(): AccountRow {
    const r = this.#get('SELECT * FROM account WHERE id = 1') as Row
    return {
      modseq: big(r.modseq),
      uidValidity: n(r.uidvalidity),
      trimmedBelow: big(r.trimmed_below),
      nextMailbox: n(r.next_mailbox),
      storage: n(r.storage),
      messages: n(r.messages),
    }
  }

  setAccount(a: AccountRow): void {
    this.#run(
      'UPDATE account SET modseq = ?, uidvalidity = ?, trimmed_below = ?, next_mailbox = ?, storage = ?, messages = ? WHERE id = 1',
      a.modseq,
      a.uidValidity,
      a.trimmedBelow,
      a.nextMailbox,
      a.storage,
      a.messages,
    )
  }

  mailboxes(): MailboxRow[] {
    return this.#all('SELECT * FROM mailbox').map(toMailbox)
  }

  mailbox(id: MailboxId): MailboxRow | undefined {
    const r = this.#get('SELECT * FROM mailbox WHERE id = ?', id)
    return r && toMailbox(r)
  }

  mailboxByName(name: string): MailboxRow | undefined {
    const r = this.#get('SELECT * FROM mailbox WHERE name = ?', name)
    return r && toMailbox(r)
  }

  putMailbox(m: MailboxRow): void {
    this.#run(
      `INSERT INTO mailbox (id, name, special_use, uidvalidity, uidnext, highest_modseq, modseq, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, special_use = excluded.special_use,
         uidnext = excluded.uidnext, highest_modseq = excluded.highest_modseq, modseq = excluded.modseq,
         sort_order = excluded.sort_order`,
      m.id,
      m.name,
      JSON.stringify(m.specialUse),
      m.uidValidity,
      m.uidNext,
      m.highestModseq,
      m.modseq,
      m.sortOrder,
    )
  }

  removeMailbox(id: MailboxId): void {
    this.#run('DELETE FROM message WHERE mailbox = ?', id)
    this.#run('DELETE FROM acl WHERE mailbox = ?', id)
    this.#run('DELETE FROM metadata WHERE mailbox = ?', id)
    this.#run('DELETE FROM user_seen WHERE mailbox = ?', id)
    this.#run('DELETE FROM user_metadata WHERE mailbox = ?', id)
    this.#run('DELETE FROM mailbox WHERE id = ?', id)
  }

  uids(mailbox: MailboxId): Uint32Array {
    // one JSON text is several times faster than a row per UID
    const r = this.#get(
      'SELECT json_group_array(uid) AS uids FROM (SELECT uid FROM message WHERE mailbox = ? ORDER BY uid)',
      mailbox,
    ) as Row
    return Uint32Array.from(JSON.parse(r.uids as string) as number[])
  }

  messages(mailbox: MailboxId, uids: readonly Uid[], withIndex: boolean, withBody = withIndex): MessageRow[] {
    if (!uids.length) return []
    const cols = withIndex
      ? withBody
        ? `${MESSAGE_COLUMNS}, i.idx, b.body`
        : `${MESSAGE_COLUMNS}, i.idx`
      : MESSAGE_COLUMNS
    const join = withIndex ? (withBody ? INDEX_BODY_JOIN : INDEX_ONLY_JOIN) : ''
    return this.#all(
      `SELECT ${cols} FROM message m ${join}
       WHERE m.mailbox = ? AND m.uid IN (SELECT value FROM json_each(?)) ORDER BY m.uid`,
      mailbox,
      JSON.stringify(uids),
    ).map(toMessage)
  }

  scan(
    mailbox: MailboxId,
    after: Uid,
    limit: number,
    withIndex: boolean,
    until = 0xffff_ffff,
    withBody = withIndex,
  ): MessageRow[] {
    const cols = withIndex
      ? withBody
        ? `${MESSAGE_COLUMNS}, i.idx, b.body`
        : `${MESSAGE_COLUMNS}, i.idx`
      : MESSAGE_COLUMNS
    const join = withIndex ? (withBody ? INDEX_BODY_JOIN : INDEX_ONLY_JOIN) : ''
    return this.#all(
      `SELECT ${cols} FROM message m ${join}
       WHERE m.mailbox = ? AND m.uid > ? AND m.uid <= ? ORDER BY m.uid LIMIT ?`,
      mailbox,
      after,
      until,
      limit,
    ).map(toMessage)
  }

  /**
   * With a prefilter, SQL examines a window of messages (smaller when it reads the body) and returns only candidates;
   * without one, every message of the page is a candidate. Text keys read `message_search` and `message_body`, never
   * the full index.
   */
  search(mailbox: MailboxId, q: SearchQuery, after: Uid, limit: number) {
    const filter = prefilter(q)
    const body = needsBody(q)
    const cols = [MESSAGE_COLUMNS, ...(needsIndex(q) ? [SEARCH_COLUMNS] : []), ...(body ? ['b.body'] : [])]
    const joins = [
      ...(needsIndex(q) ? ['JOIN message_search s ON s.id = m.id'] : []),
      ...(body ? ['JOIN message_body b ON b.id = m.id'] : []),
    ]
    const window = !filter ? limit : body ? BODY_WINDOW : HEADER_WINDOW
    const stmt = this.#searchStmt(
      `SELECT ${cols.join(', ')}
       FROM (SELECT * FROM message WHERE mailbox = ? AND uid > ? ORDER BY uid LIMIT ?) m ${joins.join(' ')}
       ${filter ? `WHERE ${filter.sql}` : ''} ORDER BY m.uid LIMIT ?`,
    )
    const rows = (stmt.all(mailbox, after, window, ...(filter?.params ?? []), limit) as Row[]).map(toQueryRow)
    if (rows.length === limit) return { rows, last: (rows.at(-1) as QueryRow).uid }
    if (!filter) return { rows, last: null }
    const end = this.#get(
      'SELECT uid FROM message WHERE mailbox = ? AND uid > ? ORDER BY uid LIMIT 1 OFFSET ?',
      mailbox,
      after,
      window - 1,
    )
    return { rows, last: end ? n(end.uid) : null }
  }

  changedUids(mailbox: MailboxId, since: Modseq, after: Uid, limit: number): Uid[] {
    return this.#all(
      'SELECT uid FROM message WHERE mailbox = ? AND uid > ? AND modseq > ? ORDER BY uid LIMIT ?',
      mailbox,
      after,
      since,
      limit,
    ).map((r) => n(r.uid))
  }

  counts(mailbox: MailboxId): MailboxCounts {
    const r = this.#get(
      `SELECT count(*) AS messages, coalesce(sum(1 - seen), 0) AS unseen, min(CASE seen WHEN 0 THEN uid END) AS first,
         coalesce(sum(deleted), 0) AS deleted, coalesce(sum(size), 0) AS size FROM message WHERE mailbox = ?`,
      mailbox,
    ) as Row
    const keywords = new Map<string, string>()
    for (const k of this.#all(
      `SELECT DISTINCT j.value AS k FROM message, json_each(message.flags) AS j
       WHERE message.mailbox = ? AND ${KEYWORD_ROWS} AND substr(j.value, 1, 1) != '\\'`,
      mailbox,
    ))
      if (!keywords.has((k.k as string).toLowerCase())) keywords.set((k.k as string).toLowerCase(), k.k as string)
    return {
      messages: n(r.messages),
      unseen: n(r.unseen),
      firstUnseen: r.first === null ? null : n(r.first),
      deleted: n(r.deleted),
      size: n(r.size),
      keywords: [...keywords.values()],
    }
  }

  insertMessage(m: MessageRow & { readonly index: MessageIndex }): void {
    const { id } = this.#get(
      `INSERT INTO message (mailbox, uid, email_id, thread_id, blob, size, internal_date, save_date, flags, seen, deleted, modseq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      m.mailbox,
      m.uid,
      m.emailId,
      m.threadId,
      m.blob,
      m.size,
      m.internalDate,
      m.saveDate,
      JSON.stringify(m.flags),
      hasFlag(m.flags, '\\Seen') ? 1 : 0,
      hasFlag(m.flags, '\\Deleted') ? 1 : 0,
      m.modseq,
    ) as { id: bigint }
    const { body, ...text } = m.index.text
    this.#run('INSERT INTO message_index (id, idx) VALUES (?, ?)', id, JSON.stringify({ ...m.index, text }))
    this.#run(
      `INSERT INTO message_search (id, subject, from_text, to_text, cc_text, bcc_text, headers, sent_date, date_header)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      text.subject,
      text.from,
      text.to,
      text.cc,
      text.bcc,
      JSON.stringify(text.headers),
      m.index.sort.date,
      m.index.envelope.date,
    )
    this.#run('INSERT INTO message_body (id, body) VALUES (?, ?)', id, body)
  }

  setFlags(mailbox: MailboxId, uid: Uid, flags: readonly Flag[], modseq: Modseq): void {
    this.#run(
      'UPDATE message SET flags = ?, seen = ?, deleted = ?, modseq = ? WHERE mailbox = ? AND uid = ?',
      JSON.stringify(flags),
      hasFlag(flags, '\\Seen') ? 1 : 0,
      hasFlag(flags, '\\Deleted') ? 1 : 0,
      modseq,
      mailbox,
      uid,
    )
  }

  deleteMessage(mailbox: MailboxId, uid: Uid): void {
    this.#run('DELETE FROM message WHERE mailbox = ? AND uid = ?', mailbox, uid)
    this.#run('DELETE FROM user_seen WHERE mailbox = ? AND uid = ?', mailbox, uid)
  }

  addChange(change: Change): void {
    const { type, modseq, mailbox, ...data } = change
    this.#run(
      'INSERT INTO change (modseq, type, mailbox, data) VALUES (?, ?, ?, ?)',
      modseq,
      type,
      mailbox,
      JSON.stringify(data),
    )
  }

  changes(since: Modseq, until: Modseq, limit: number): Change[] {
    return this.#all(
      'SELECT * FROM change WHERE modseq > ? AND modseq <= ? ORDER BY modseq, pos LIMIT ?',
      since,
      until,
      Math.min(limit, Number.MAX_SAFE_INTEGER),
    ).map(toChange)
  }

  expungedSince(mailbox: MailboxId, since: Modseq): Uid[] {
    const out: Uid[] = []
    for (const r of this.#all(
      "SELECT data FROM change WHERE type = 'expunge' AND mailbox = ? AND modseq > ?",
      mailbox,
      since,
    )) {
      const { uids } = JSON.parse(r.data as string) as { uids: { ranges: [number, number][] } }
      for (const [first, last] of uids.ranges) for (let u = first; u <= last; u++) out.push(u)
    }
    return out
  }

  trimChanges(before: Modseq): number {
    return this.#run('DELETE FROM change WHERE modseq < ?', before)
  }

  subscriptions(): string[] {
    return this.#all('SELECT name FROM subscription').map((r) => r.name as string)
  }

  setSubscribed(name: string, subscribed: boolean): void {
    if (subscribed) this.#run('INSERT OR IGNORE INTO subscription (name) VALUES (?)', name)
    else this.#run('DELETE FROM subscription WHERE name = ?', name)
  }

  acl(mailbox: MailboxId): AclEntry[] {
    return this.#all('SELECT identifier, rights FROM acl WHERE mailbox = ? ORDER BY identifier', mailbox).map((r) => ({
      identifier: r.identifier as string,
      rights: r.rights as string,
    }))
  }

  setAcl(mailbox: MailboxId, identifier: string, rights: string | null): void {
    if (rights === null) this.#run('DELETE FROM acl WHERE mailbox = ? AND identifier = ?', mailbox, identifier)
    else
      this.#run(
        'INSERT INTO acl (mailbox, identifier, rights) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET rights = excluded.rights',
        mailbox,
        identifier,
        rights,
      )
  }

  metadata(mailbox: MailboxId | null): { readonly name: string; readonly value: Uint8Array }[] {
    return this.#all('SELECT name, value FROM metadata WHERE mailbox = ?', mailbox ?? '').map((r) => ({
      name: r.name as string,
      value: r.value as Uint8Array,
    }))
  }

  setMetadata(mailbox: MailboxId | null, name: string, value: Uint8Array | null): void {
    if (value === null) this.#run('DELETE FROM metadata WHERE mailbox = ? AND name = ?', mailbox ?? '', name)
    else
      this.#run(
        'INSERT INTO metadata (mailbox, name, value) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value',
        mailbox ?? '',
        name,
        value,
      )
  }

  userSeen(principal: PrincipalId, mailbox: MailboxId, uids: readonly Uid[]): UserSeenRow[] {
    return this.#all(
      `SELECT uid, seen, modseq FROM user_seen
       WHERE principal = ? AND mailbox = ? AND uid IN (SELECT value FROM json_each(?)) ORDER BY uid`,
      principal,
      mailbox,
      JSON.stringify(uids),
    ).map(toSeen)
  }

  setUserSeen(principal: PrincipalId, mailbox: MailboxId, uid: Uid, seen: boolean, modseq: Modseq): void {
    this.#run(
      `INSERT INTO user_seen (principal, mailbox, uid, seen, modseq) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET seen = excluded.seen, modseq = excluded.modseq`,
      principal,
      mailbox,
      uid,
      seen ? 1 : 0,
      modseq,
    )
  }

  everyUserSeen(mailbox: MailboxId, uids: readonly Uid[]) {
    return this.#all(
      `SELECT principal, uid, seen, modseq FROM user_seen
       WHERE mailbox = ? AND uid IN (SELECT value FROM json_each(?))`,
      mailbox,
      JSON.stringify(uids),
    ).map((r) => ({ ...toSeen(r), principal: r.principal as PrincipalId }))
  }

  userUnseen(principal: PrincipalId, mailbox: MailboxId) {
    const r = this.#get(
      `SELECT count(*) AS unseen, min(m.uid) AS first FROM message m WHERE m.mailbox = ? AND NOT EXISTS
         (SELECT 1 FROM user_seen u WHERE u.principal = ? AND u.mailbox = m.mailbox AND u.uid = m.uid AND u.seen = 1)`,
      mailbox,
      principal,
    ) as Row
    return { unseen: n(r.unseen), firstUnseen: r.first === null ? null : n(r.first) }
  }

  userChangedUids(principal: PrincipalId, mailbox: MailboxId, since: Modseq, after: Uid, limit: number): Uid[] {
    return this.#all(
      'SELECT uid FROM user_seen WHERE principal = ? AND mailbox = ? AND uid > ? AND modseq > ? ORDER BY uid LIMIT ?',
      principal,
      mailbox,
      after,
      since,
      limit,
    ).map((r) => n(r.uid))
  }

  userSubscriptions(principal: PrincipalId): string[] {
    return this.#all('SELECT name FROM user_subscription WHERE principal = ?', principal).map((r) => r.name as string)
  }

  setUserSubscribed(principal: PrincipalId, name: string, subscribed: boolean): void {
    if (subscribed)
      this.#run('INSERT OR IGNORE INTO user_subscription (principal, name) VALUES (?, ?)', principal, name)
    else this.#run('DELETE FROM user_subscription WHERE principal = ? AND name = ?', principal, name)
  }

  userMetadata(principal: PrincipalId, mailbox: MailboxId | null) {
    return this.#all(
      'SELECT name, value FROM user_metadata WHERE principal = ? AND mailbox = ?',
      principal,
      mailbox ?? '',
    ).map((r) => ({ name: r.name as string, value: r.value as Uint8Array }))
  }

  setUserMetadata(principal: PrincipalId, mailbox: MailboxId | null, name: string, value: Uint8Array | null): void {
    if (value === null)
      this.#run(
        'DELETE FROM user_metadata WHERE principal = ? AND mailbox = ? AND name = ?',
        principal,
        mailbox ?? '',
        name,
      )
    else
      this.#run(
        `INSERT INTO user_metadata (principal, mailbox, name, value) VALUES (?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET value = excluded.value`,
        principal,
        mailbox ?? '',
        name,
        value,
      )
  }

  blobs(after: string, limit: number): BlobId[] {
    return this.#all('SELECT DISTINCT blob FROM message WHERE blob > ? ORDER BY blob LIMIT ?', after, limit).map(
      (r) => r.blob as BlobId,
    )
  }
}
