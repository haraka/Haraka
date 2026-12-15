import { randomBytes } from 'node:crypto'
import type { AccountId, BlobId, MailboxId, MessageId, Modseq, PrincipalId, ThreadId, Uid } from 'haraka/core'
import type { MessageIndex } from '@haraka/message-index'
import type { Change, ChangesResult } from '../changes.ts'
import type { AccountOpenOptions, CopyResult, MailboxPatch, NewMessage, VerifyReport } from '../driver.ts'
import { StoreError } from '../errors.ts'
import { applyFlagChange, hasFlag, normalizeFlags, sameFlags } from '../flags.ts'
import type {
  AclEntry,
  FlagChange,
  MailboxInfo,
  MailboxStatus,
  MessageMeta,
  MetaField,
  MetadataEntry,
  QuotaRoot,
  SearchQuery,
  SortKey,
  SpecialUse,
  UidSet,
} from '../model.ts'
import { ancestorNames, DELIMITER, isWithin, normalizeMailboxName, parentName } from '../names.ts'
import { matchesQuery, sortRows } from '../query.ts'
import { EMPTY_UID_SET, hasUid, intersectSorted, intersectUidSets, uidSet } from '../uidset.ts'
import type { MailboxRow, MessageRow, Tables, UserSeenRow } from './tables.ts'

const MAX_UID = 0xffff_ffff
const INDEX_FIELDS: readonly MetaField[] = ['envelope', 'bodyStructure', 'preview', 'sort', 'thread', 'index']
/** RFC 7162: mod-sequences are 63-bit. */
const MAX_MODSEQ = 2n ** 63n - 1n

export interface EngineOptions {
  /** Wall clock, ms; injectable for tests. */
  readonly now?: () => number
  /** Opaque EMAILID/THREADID source; random by default so restored ids never collide with new ones. */
  readonly newId?: (kind: 'email' | 'thread') => string
}

export type CopyMove = {
  readonly from: MailboxId
  readonly uids: UidSet
  readonly to: MailboxId
  readonly move: boolean
}

/**
 * An account opened for a principal other than its owner (`AccountOpenOptions.perUser`): its subscriptions and
 * `/private` metadata are its own, and with `seen` its \Seen too (docs/reference/sharing.md §4).
 */
export interface UserScope {
  readonly principal: PrincipalId
  readonly seen: boolean
}

/** `engineDriver` options for `AccountOpenOptions`: the scope, or nothing for the owner. */
export const userScope = (o: AccountOpenOptions | undefined): { user?: UserScope } =>
  o?.perUser ? { user: { principal: o.perUser, seen: o.seen !== 'shared' } } : {}

const SEEN = '\\Seen'
export const withoutSeen = (flags: readonly string[]) => flags.filter((f) => f.toLowerCase() !== '\\seen')

/** Rows with a sharee's own \Seen rows applied: its \Seen, and the later MODSEQ. Drivers without `Tables` use it too. */
export function overlaySeen<R extends Pick<MessageRow, 'uid' | 'flags' | 'modseq'>>(
  rows: readonly R[],
  seenRows: readonly UserSeenRow[],
): R[] {
  const mine = new Map(seenRows.map((s) => [s.uid, s]))
  return rows.map((r) => {
    const s = mine.get(r.uid)
    const flags = withoutSeen(r.flags)
    return {
      ...r,
      flags: s?.seen ? normalizeFlags([...flags, SEEN]) : flags,
      modseq: s && s.modseq > r.modseq ? s.modseq : r.modseq,
    }
  })
}

/**
 * A change-log entry as a sharee with its own \Seen reads it: a shared `flags` entry loses its flag list (it holds the
 * owner's \Seen), an `append` gets the sharee's \Seen (`seen`).
 */
export function changeSeenAs(c: Change, seen: boolean): Change {
  if (c.type === 'flags' && c.flags) {
    const { flags: _, ...rest } = c
    return rest
  }
  if (c.type !== 'append') return c
  return { ...c, flags: seen ? normalizeFlags([...withoutSeen(c.flags), SEEN]) : withoutSeen(c.flags) }
}

/** Whether `q` reads \Seen or MODSEQ, which a per-user scope overlays. */
export function readsUserState(q: SearchQuery): boolean {
  if ('op' in q) return (q.op === 'not' ? [q.of] : q.of).some(readsUserState)
  return q.key === 'modseq' || (q.key === 'flag' && q.flag.toLowerCase() === '\\seen')
}

/** A change-log entry `user` may read: shared entries, and per-user ones of its own. */
export const readableBy = (c: Change, user: UserScope | undefined) =>
  !('principal' in c) || c.principal === undefined || c.principal === user?.principal

const randomId = (kind: 'email' | 'thread') => `${kind === 'email' ? 'M' : 'T'}${randomBytes(9).toString('base64url')}`

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

const noMailbox = (id: string) => new StoreError('STORE_NO_MAILBOX', `mailbox ${id} does not exist`)

/**
 * The 08 §6.1 driver semantics over synchronous `Tables`. Every mutation runs in one `tables.atomic` unit and labels
 * its changes with one freshly allocated MODSEQ; validation happens before the first write, and `atomic` undoes the
 * rest if anything throws (contract 10). Used by the in-memory driver and store-sqlite.
 */
export class StoreEngine {
  readonly account: AccountId
  readonly tables: Tables
  readonly #now: () => number
  readonly #newId: (kind: 'email' | 'thread') => string
  /** `claimRecent` marks: in memory, one engine per account in the process that owns it (contract 11). */
  readonly #recent = new Map<MailboxId, Uid>()

  constructor(account: AccountId, tables: Tables, opts: EngineOptions = {}) {
    this.account = account
    this.tables = tables
    this.#now = opts.now ?? Date.now
    this.#newId = opts.newId ?? randomId
  }

  /** Account setup for `MailStoreDriver.createAccount`: initial mailboxes, subscribed. */
  init(mailboxes: readonly { readonly name: string; readonly specialUse: readonly SpecialUse[] }[]): void {
    this.tables.atomic(() => {
      for (const mb of mailboxes) {
        const info = this.#create(normalizeMailboxName(mb.name), mb.specialUse)
        this.#subscribe(info.name, true)
      }
    })
  }

  #mailbox(id: MailboxId): MailboxRow {
    const row = this.tables.mailbox(id)
    if (!row) throw noMailbox(id)
    return row
  }

  #allocate(): Modseq {
    const acc = this.tables.account()
    const modseq = acc.modseq + 1n
    this.tables.setAccount({ ...acc, modseq })
    return modseq
  }

  #info(row: MailboxRow, subs: ReadonlySet<string>): MailboxInfo {
    const parent = parentName(row.name)
    return {
      id: row.id,
      name: row.name,
      delimiter: DELIMITER,
      parent: parent === null ? null : (this.tables.mailboxByName(parent)?.id ?? null),
      specialUse: row.specialUse,
      subscribed: subs.has(row.name),
      uidValidity: row.uidValidity,
      sortOrder: row.sortOrder,
      selectable: true,
      modseq: row.modseq,
    }
  }

  #subscriptions(user: UserScope | undefined): string[] {
    return user ? this.tables.userSubscriptions(user.principal) : this.tables.subscriptions()
  }

  mailboxInfo(id: MailboxId, user?: UserScope): MailboxInfo {
    return this.#info(this.#mailbox(id), new Set(this.#subscriptions(user)))
  }

  mailboxes(user?: UserScope): MailboxInfo[] {
    const subs = new Set(this.#subscriptions(user))
    return this.tables
      .mailboxes()
      .toSorted((a, b) => (a.name < b.name ? -1 : 1))
      .map((r) => this.#info(r, subs))
  }

  status(id: MailboxId, user?: UserScope): MailboxStatus {
    const row = this.#mailbox(id)
    const counts = this.tables.counts(id)
    const c = user?.seen ? { ...counts, ...this.tables.userUnseen(user.principal, id) } : counts
    return {
      id,
      uidValidity: row.uidValidity,
      uidNext: row.uidNext,
      highestModseq: row.highestModseq,
      messages: c.messages,
      unseen: c.unseen,
      firstUnseen: c.firstUnseen,
      size: c.size,
      deleted: c.deleted,
      appendLimit: null,
      keywords: c.keywords,
    }
  }

  uids(id: MailboxId): Uint32Array {
    this.#mailbox(id)
    return this.tables.uids(id)
  }

  /** UIDs of `set` that exist, ascending. */
  members(id: MailboxId, set: UidSet): Uid[] {
    return intersectSorted(set, this.uids(id))
  }

  /**
   * Up to `limit` messages of `set` with uid > `after`, ascending; `last` is null once the set is exhausted. Small
   * ranges are read by UID and large ones by range scan, so a page never touches more than `limit` UIDs or rows.
   */
  metaPage(
    id: MailboxId,
    set: UidSet,
    after: Uid,
    limit: number,
    fields: readonly MetaField[],
    user?: UserScope,
  ): { readonly items: MessageMeta[]; readonly last: Uid | null } {
    this.#mailbox(id)
    const want = new Set(fields)
    const withIndex = INDEX_FIELDS.some((f) => want.has(f))
    const withBody = want.has('index')
    const rows: MessageRow[] = []
    let byUid: Uid[] = []
    const flush = () => {
      if (byUid.length) rows.push(...this.tables.messages(id, byUid, withIndex, withBody))
      byUid = []
    }
    const page = (last: Uid | null) => ({ items: this.#overlay(id, rows, user).map((r) => metaOf(r, want)), last })
    let budget = limit
    for (const [first, end] of set.ranges) {
      if (end <= after) continue
      if (budget === 0) {
        flush()
        return page(after)
      }
      const from = Math.max(first, after + 1)
      if (end - from < budget) {
        for (let uid = from; uid <= end; uid++) byUid.push(uid)
        budget -= end - from + 1
      } else {
        flush()
        const got = this.tables.scan(id, from - 1, budget, withIndex, end, withBody)
        rows.push(...got)
        if (got.length === budget) return page((got.at(-1) as MessageRow).uid)
        // an empty scan still spends budget, so a page of sparse ranges stays bounded
        budget -= Math.max(1, got.length)
      }
      after = end
    }
    flush()
    return page(null)
  }

  /** Rows as `user` sees them: its own \Seen, and the later of the row's and its \Seen row's MODSEQ. */
  #overlay<R extends Pick<MessageRow, 'uid' | 'flags' | 'modseq'>>(
    id: MailboxId,
    rows: readonly R[],
    user: UserScope | undefined,
  ): R[] {
    if (!user?.seen || !rows.length) return rows as R[]
    return overlaySeen(
      rows,
      this.tables.userSeen(
        user.principal,
        id,
        rows.map((r) => r.uid),
      ),
    )
  }

  changedUids(id: MailboxId, since: Modseq, after: Uid, limit: number, user?: UserScope): Uid[] {
    this.#mailbox(id)
    const shared = this.tables.changedUids(id, since, after, limit)
    if (!user?.seen) return shared
    const own = this.tables.userChangedUids(user.principal, id, since, after, limit)
    return [...new Set([...shared, ...own])].sort((a, b) => a - b).slice(0, limit)
  }

  vanished(id: MailboxId, since: Modseq, within?: UidSet): UidSet {
    const row = this.#mailbox(id)
    if (since >= this.tables.account().trimmedBelow - 1n) {
      const gone = this.tables.expungedSince(id, since)
      return uidSet(within ? gone.filter((u) => hasUid(within, u)) : gone)
    }
    // tombstones are gone: RFC 7162 §3.2.5.1 lets the server report every UID that does not exist (a superset), and
    // UIDNEXT may be in the millions, so the gaps stay ranges
    const gaps: [Uid, Uid][] = []
    let next = 1
    for (const uid of this.tables.uids(id)) {
      if (uid > next) gaps.push([next, uid - 1])
      next = uid + 1
    }
    if (next < row.uidNext) gaps.push([next, row.uidNext - 1])
    return within ? intersectUidSets({ ranges: gaps }, within) : { ranges: gaps }
  }

  #insert(mb: MailboxRow, msg: NewMessage | MessageRow, uid: Uid, modseq: Modseq, saveDate: number): MessageRow {
    const index = msg.index as MessageIndex
    const row: MessageRow & { index: MessageIndex } = {
      mailbox: mb.id,
      uid,
      emailId: msg.emailId ?? (this.#newId('email') as MessageId),
      threadId: msg.threadId ?? (this.#newId('thread') as ThreadId),
      blob: msg.blob,
      size: index.size,
      internalDate: msg.internalDate,
      saveDate,
      flags: normalizeFlags(msg.flags),
      modseq,
      index,
    }
    this.tables.insertMessage(row)
    this.tables.addChange({
      type: 'append',
      modseq,
      mailbox: mb.id,
      uid,
      emailId: row.emailId,
      flags: row.flags,
      ...((msg as NewMessage).delivered && { delivered: true }),
    })
    return row
  }

  #quota(dMessages: number, dStorage: number): void {
    const acc = this.tables.account()
    this.tables.setAccount({ ...acc, messages: acc.messages + dMessages, storage: acc.storage + dStorage })
  }

  #checkUidSpace(mb: MailboxRow, n: number): void {
    if (mb.uidNext + n - 1 > MAX_UID) throw new StoreError('STORE_LIMIT', `mailbox ${mb.name} is out of UIDs`)
  }

  /** A sharee's \Seen goes to its own row instead of the shared flags. */
  #split(msg: NewMessage, user: UserScope | undefined): { readonly msg: NewMessage; readonly seen: boolean } {
    if (!user?.seen) return { msg, seen: false }
    return { msg: { ...msg, flags: withoutSeen(msg.flags) }, seen: hasFlag(msg.flags, SEEN) }
  }

  #own(id: MailboxId, uid: Uid, seen: boolean, modseq: Modseq, user: UserScope | undefined): void {
    if (seen) this.tables.setUserSeen((user as UserScope).principal, id, uid, true, modseq)
  }

  append(id: MailboxId, messages: readonly NewMessage[], user?: UserScope) {
    return this.tables.atomic(() => {
      const mb = this.#mailbox(id)
      this.#checkUidSpace(mb, messages.length)
      for (const m of messages) {
        normalizeFlags(m.flags)
        if (!Number.isFinite(m.internalDate)) throw new StoreError('STORE_CANNOT', 'invalid internal date')
      }
      const modseq = this.#allocate()
      const now = this.#now()
      const uids = messages.map((m, i) => {
        const { msg, seen } = this.#split(m, user)
        const uid = this.#insert(mb, msg, mb.uidNext + i, modseq, now).uid
        this.#own(id, uid, seen, modseq, user)
        return uid
      })
      this.tables.putMailbox({ ...mb, uidNext: mb.uidNext + messages.length, highestModseq: modseq })
      this.#quota(
        messages.length,
        messages.reduce((n, m) => n + m.index.size, 0),
      )
      return { uidValidity: mb.uidValidity, uids, modseq }
    })
  }

  setFlags(id: MailboxId, uids: UidSet, change: FlagChange, unchangedSince: Modseq | null, user?: UserScope) {
    return this.tables.atomic(() => {
      const mb = this.#mailbox(id)
      const stored = this.tables.messages(id, intersectSorted(uids, this.tables.uids(id)), false)
      const seen = new Map(this.#overlay(id, stored, user).map((r) => [r.uid, r]))
      const failed: Uid[] = []
      const updates: [Uid, ReturnType<typeof applyFlagChange>][] = []
      const own: [Uid, boolean][] = []
      for (const row of stored) {
        const mine = seen.get(row.uid) as MessageRow
        if (unchangedSince !== null && mine.modseq > unchangedSince) {
          failed.push(row.uid)
          continue
        }
        const next = applyFlagChange(mine.flags, change)
        // a sharee's \Seen goes to its own row; the owner's stays in the shared flags
        const shared = user?.seen
          ? normalizeFlags([...withoutSeen(next), ...row.flags.filter((f) => f === SEEN)])
          : next
        if (!sameFlags(shared, row.flags)) updates.push([row.uid, shared])
        if (user?.seen && hasFlag(next, SEEN) !== hasFlag(mine.flags, SEEN)) own.push([row.uid, hasFlag(next, SEEN)])
      }
      if (!updates.length && !own.length) return { modified: EMPTY_UID_SET, failed: uidSet(failed), modseq: null }
      const modseq = this.#allocate()
      for (const [uid, flags] of updates) this.tables.setFlags(id, uid, flags, modseq)
      if (updates.length) {
        const first = (updates[0] as (typeof updates)[0])[1]
        const same = updates.every(([, f]) => sameFlags(f, first))
        this.tables.addChange({
          type: 'flags',
          modseq,
          mailbox: id,
          uids: uidSet(updates.map(([uid]) => uid)),
          ...(same ? { flags: first } : {}),
        })
      }
      if (own.length) {
        const principal = (user as UserScope).principal
        for (const [uid, value] of own) this.tables.setUserSeen(principal, id, uid, value, modseq)
        this.tables.addChange({ type: 'flags', modseq, mailbox: id, uids: uidSet(own.map(([uid]) => uid)), principal })
      }
      this.tables.putMailbox({ ...mb, highestModseq: modseq })
      return { modified: uidSet([...updates, ...own].map(([uid]) => uid)), failed: uidSet(failed), modseq }
    })
  }

  #remove(mb: MailboxRow, rows: readonly MessageRow[], modseq: Modseq): void {
    for (const r of rows) this.tables.deleteMessage(mb.id, r.uid)
    const sorted = rows.toSorted((a, b) => a.uid - b.uid)
    this.tables.addChange({
      type: 'expunge',
      modseq,
      mailbox: mb.id,
      uids: uidSet(sorted.map((r) => r.uid)),
      emailIds: sorted.map((r) => r.emailId),
    })
    this.#quota(-rows.length, -rows.reduce((n, r) => n + r.size, 0))
  }

  copy({ from, uids, to, move }: CopyMove): CopyResult {
    return this.tables.atomic(() => {
      const src = this.#mailbox(from)
      const dst = this.#mailbox(to)
      const rows = this.tables.messages(from, intersectSorted(uids, this.tables.uids(from)), true)
      if (!rows.length) return { uidValidity: dst.uidValidity, mapping: [], modseq: this.tables.account().modseq }
      this.#checkUidSpace(dst, rows.length)
      const modseq = this.#allocate()
      const now = this.#now()
      // every sharee's own \Seen travels with the message; a move's delete drops the source rows
      const seenBy = Map.groupBy(
        this.tables.everyUserSeen(
          from,
          rows.map((r) => r.uid),
        ),
        (s) => s.uid,
      )
      if (move) {
        this.#remove(src, rows, modseq)
        this.tables.putMailbox({ ...src, highestModseq: modseq })
      }
      const target = this.#mailbox(to)
      const mapping = rows.map((r, i) => {
        const uid = this.#insert(target, r, target.uidNext + i, modseq, now).uid
        for (const s of seenBy.get(r.uid) ?? []) this.tables.setUserSeen(s.principal, to, uid, s.seen, modseq)
        return [r.uid, uid] as const
      })
      this.tables.putMailbox({ ...target, uidNext: target.uidNext + rows.length, highestModseq: modseq })
      this.#quota(
        rows.length,
        rows.reduce((n, r) => n + r.size, 0),
      )
      return { uidValidity: dst.uidValidity, mapping, modseq }
    })
  }

  /** Removes messages flagged `\Deleted` within `uids` (null = the whole mailbox): RFC 9051 EXPUNGE, RFC 4315 UID EXPUNGE. */
  expunge(id: MailboxId, uids: UidSet | null) {
    return this.tables.atomic(() => {
      const mb = this.#mailbox(id)
      const all = this.tables.uids(id)
      const rows = this.tables
        .messages(id, uids ? intersectSorted(uids, all) : [...all], false)
        .filter((r) => hasFlag(r.flags, '\\Deleted'))
      if (!rows.length) return { expunged: EMPTY_UID_SET, modseq: null }
      const modseq = this.#allocate()
      this.#remove(mb, rows, modseq)
      this.tables.putMailbox({ ...mb, highestModseq: modseq })
      return { expunged: uidSet(rows.map((r) => r.uid)), modseq }
    })
  }

  replace(id: MailboxId, old: Uid, message: NewMessage, user?: UserScope) {
    return this.tables.atomic(() => {
      const mb = this.#mailbox(id)
      const [prev] = this.tables.messages(id, [old], false)
      if (!prev) throw new StoreError('STORE_NO_MESSAGE', `message ${old} does not exist`)
      this.#checkUidSpace(mb, 1)
      normalizeFlags(message.flags)
      const modseq = this.#allocate()
      this.#remove(mb, [prev], modseq)
      const { msg, seen } = this.#split(message, user)
      const uid = this.#insert(mb, msg, mb.uidNext, modseq, this.#now()).uid
      this.#own(id, uid, seen, modseq, user)
      this.#quota(1, message.index.size)
      this.tables.putMailbox({ ...mb, uidNext: mb.uidNext + 1, highestModseq: modseq })
      return { uid, modseq }
    })
  }

  /** One step of a query: the matching UIDs, and the last UID the step covered (null at the end of the mailbox). */
  queryPage(
    id: MailboxId,
    q: SearchQuery,
    after: Uid,
    limit: number,
    user?: UserScope,
  ): { readonly uids: Uid[]; readonly last: Uid | null } {
    const { rows, last } = this.#search(id, q, after, limit, user)
    return { uids: rows.map((r) => r.uid), last }
  }

  emailIdsPage(id: MailboxId, q: SearchQuery, after: Uid, limit: number, user?: UserScope) {
    const { rows, last } = this.#search(id, q, after, limit, user)
    return { ids: rows.map((r) => r.emailId), last }
  }

  #search(id: MailboxId, q: SearchQuery, after: Uid, limit: number, user: UserScope | undefined) {
    this.#mailbox(id)
    // the tables prefilter on the shared \Seen and MODSEQ columns, which a sharee's own state overrides
    const overlaid = user?.seen === true && readsUserState(q)
    const page = this.tables.search(id, overlaid ? { key: 'all' } : q, after, limit)
    const now = this.#now()
    const rows = overlaid ? this.#overlay(id, page.rows, user) : page.rows
    return { rows: rows.filter((r) => matchesQuery(q, r, now)), last: page.last }
  }

  sortRows(id: MailboxId, keys: readonly SortKey[], uids: readonly Uid[]): Uid[] {
    this.#mailbox(id)
    return sortRows(this.tables.messages(id, uids, true, false), keys)
  }

  #create(name: string, specialUse: readonly SpecialUse[]): MailboxRow {
    const acc = this.tables.account()
    const uidValidity = Math.max(acc.uidValidity + 1, Math.floor(this.#now() / 1000))
    if (uidValidity > MAX_UID) throw new StoreError('STORE_LIMIT', 'UIDVALIDITY space exhausted')
    const modseq = this.#allocate()
    const id = `${this.tables.account().nextMailbox}` as MailboxId
    this.tables.setAccount({ ...this.tables.account(), uidValidity, nextMailbox: acc.nextMailbox + 1 })
    const row: MailboxRow = {
      id,
      name,
      specialUse: [...specialUse],
      uidValidity,
      uidNext: 1,
      highestModseq: modseq,
      modseq,
      sortOrder: 0,
    }
    this.tables.putMailbox(row)
    this.tables.addChange({ type: 'mailbox-create', modseq, mailbox: id, name })
    return row
  }

  #ensureParents(name: string): void {
    for (const parent of ancestorNames(name)) if (!this.tables.mailboxByName(parent)) this.#create(parent, [])
  }

  createMailbox(name: string, opts: { readonly specialUse?: readonly SpecialUse[] }): MailboxInfo {
    return this.tables.atomic(() => {
      const norm = normalizeMailboxName(name)
      if (this.tables.mailboxByName(norm)) throw new StoreError('STORE_EXISTS', `mailbox ${norm} exists`)
      this.#ensureParents(norm)
      return this.mailboxInfo(this.#create(norm, opts.specialUse ?? []).id)
    })
  }

  renameMailbox(id: MailboxId, name: string): MailboxInfo {
    return this.tables.atomic(() => {
      const mb = this.#mailbox(id)
      const to = normalizeMailboxName(name)
      if (this.tables.mailboxByName(to)) throw new StoreError('STORE_EXISTS', `mailbox ${to} exists`)
      if (isWithin(to, mb.name)) throw new StoreError('STORE_CANNOT', `cannot rename ${mb.name} into itself`)
      this.#ensureParents(to)
      if (mb.name === 'INBOX') return this.mailboxInfo(this.#renameInbox(mb, to))
      const modseq = this.#allocate()
      const moved = this.tables.mailboxes().filter((r) => r.id === id || isWithin(r.name, mb.name))
      for (const r of moved) {
        const next = to + r.name.slice(mb.name.length)
        this.tables.putMailbox({ ...r, name: next, modseq })
        this.tables.addChange({ type: 'mailbox-rename', modseq, mailbox: r.id, from: r.name, to: next })
      }
      return this.mailboxInfo(id)
    })
  }

  /** RFC 9051 §6.3.6: renaming INBOX moves its messages to a new mailbox and leaves INBOX empty; children stay. */
  #renameInbox(inbox: MailboxRow, to: string): MailboxId {
    const target = this.#create(to, [])
    const rows = this.tables.messages(inbox.id, [...this.tables.uids(inbox.id)], true)
    if (rows.length) this.copy({ from: inbox.id, uids: uidSet(rows.map((r) => r.uid)), to: target.id, move: true })
    return target.id
  }

  deleteMailbox(id: MailboxId): void {
    this.tables.atomic(() => {
      const mb = this.#mailbox(id)
      if (mb.name === 'INBOX') throw new StoreError('STORE_CANNOT', 'INBOX cannot be deleted')
      if (this.tables.mailboxes().some((r) => isWithin(r.name, mb.name)))
        throw new StoreError('STORE_CANNOT', `mailbox ${mb.name} has children`)
      const c = this.tables.counts(id)
      const rows = this.tables.messages(id, [...this.tables.uids(id)], false).toSorted((a, b) => a.uid - b.uid)
      const modseq = this.#allocate()
      this.tables.removeMailbox(id)
      this.#quota(-c.messages, -c.size)
      this.tables.addChange({
        type: 'mailbox-delete',
        modseq,
        mailbox: id,
        uids: uidSet(rows.map((r) => r.uid)),
        emailIds: rows.map((r) => r.emailId),
      })
    })
  }

  /** Changes a mailbox's special-use attributes (RFC 6154) or JMAP sort order; a no-op patch writes nothing. */
  updateMailbox(id: MailboxId, patch: MailboxPatch): MailboxInfo {
    return this.tables.atomic(() => {
      const mb = this.#mailbox(id)
      const specialUse = patch.specialUse ? [...new Set(patch.specialUse)] : undefined
      if (patch.sortOrder !== undefined && !(Number.isSafeInteger(patch.sortOrder) && patch.sortOrder >= 0))
        throw new StoreError('STORE_CANNOT', 'sortOrder must be an unsigned integer')
      const changed = {
        ...(specialUse && !sameList(specialUse, mb.specialUse) ? { specialUse } : {}),
        ...(patch.sortOrder !== undefined && patch.sortOrder !== mb.sortOrder ? { sortOrder: patch.sortOrder } : {}),
      }
      if (!Object.keys(changed).length) return this.mailboxInfo(id)
      const modseq = this.#allocate()
      this.tables.putMailbox({ ...mb, ...changed, modseq })
      this.tables.addChange({ type: 'mailbox-update', modseq, mailbox: id, ...changed })
      return this.mailboxInfo(id)
    })
  }

  #subscribe(name: string, subscribed: boolean): void {
    this.tables.setSubscribed(name, subscribed)
    const mb = this.tables.mailboxByName(name)
    if (!mb) return
    const modseq = this.#allocate()
    this.tables.putMailbox({ ...mb, modseq })
    this.tables.addChange({ type: 'mailbox-update', modseq, mailbox: mb.id, subscribed })
  }

  setSubscribed(name: string, subscribed: boolean, user?: UserScope): void {
    this.tables.atomic(() => {
      const norm = normalizeMailboxName(name)
      if (this.#subscriptions(user).includes(norm) === subscribed) return
      if (!user) return this.#subscribe(norm, subscribed)
      // per user: logged for that principal only; the mailbox row (shared) is not touched
      this.tables.setUserSubscribed(user.principal, norm, subscribed)
      const mb = this.tables.mailboxByName(norm)
      if (!mb) return
      const modseq = this.#allocate()
      this.tables.addChange({ type: 'mailbox-update', modseq, mailbox: mb.id, subscribed, principal: user.principal })
    })
  }

  subscriptions(user?: UserScope): string[] {
    return this.#subscriptions(user).toSorted()
  }

  getAcl(id: MailboxId): AclEntry[] {
    this.#mailbox(id)
    return this.tables.acl(id)
  }

  setAcl(id: MailboxId, entry: AclEntry | { readonly identifier: string; readonly rights: null }): Modseq {
    return this.tables.atomic(() => {
      const mb = this.#mailbox(id)
      const rights = entry.rights === null ? null : [...new Set(entry.rights)].sort().join('')
      const modseq = this.#allocate()
      this.tables.setAcl(id, entry.identifier, rights)
      this.tables.putMailbox({ ...mb, modseq })
      this.tables.addChange({ type: 'acl', modseq, mailbox: id, entry: { identifier: entry.identifier, rights } })
      return modseq
    })
  }

  getMetadata(
    id: MailboxId | null,
    names: readonly string[],
    opts: { readonly depth: 0 | 1 | 'infinity'; readonly maxSize?: number },
    user?: UserScope,
  ): MetadataEntry[] {
    if (id !== null) this.#mailbox(id)
    const stored = this.tables.metadata(id)
    const entries = user
      ? [...stored.filter((e) => !isPrivate(e.name)), ...this.tables.userMetadata(user.principal, id)]
      : stored
    const wanted = names.map(metadataName)
    const under = (name: string, root: string) => {
      if (name === root) return true
      if (opts.depth === 0 || !name.startsWith(`${root}/`)) return false
      return opts.depth === 'infinity' || !name.slice(root.length + 1).includes('/')
    }
    return entries
      .filter((e) => wanted.some((w) => under(e.name, w)))
      .filter((e) => opts.maxSize === undefined || e.value.length <= opts.maxSize)
      .toSorted((a, b) => (a.name < b.name ? -1 : 1))
  }

  setMetadata(id: MailboxId | null, entries: readonly MetadataEntry[], user?: UserScope): Modseq {
    return this.tables.atomic(() => {
      if (id !== null) this.#mailbox(id)
      const named = entries.map((e) => ({ name: metadataName(e.name), value: e.value }))
      const modseq = this.#allocate()
      for (const e of named) {
        if (user && isPrivate(e.name)) {
          this.tables.setUserMetadata(user.principal, id, e.name, e.value)
          this.tables.addChange({ type: 'metadata', modseq, mailbox: id, name: e.name, principal: user.principal })
          continue
        }
        this.tables.setMetadata(id, e.name, e.value)
        this.tables.addChange({ type: 'metadata', modseq, mailbox: id, name: e.name })
      }
      return modseq
    })
  }

  quota(): QuotaRoot[] {
    const acc = this.tables.account()
    return [
      {
        name: '',
        resources: new Map([
          ['STORAGE', { usage: acc.storage, limit: null }],
          ['MESSAGE', { usage: acc.messages, limit: null }],
          ['MAILBOX', { usage: this.tables.mailboxes().length, limit: null }],
        ]),
      },
    ]
  }

  highestModseq(): Modseq {
    return this.tables.account().modseq
  }

  /**
   * Pages end on a MODSEQ boundary, so resuming from `highest` never skips entries of a half-read commit. Other
   * principals' per-user entries are left out; for a sharee with its own \Seen, shared flag lists lose the owner's
   * \Seen (a `flags` entry drops its list, an `append` gets the sharee's \Seen).
   */
  changesSince(since: Modseq, limit: number, user?: UserScope): ChangesResult {
    const result = this.#changesSince(since, limit)
    if (result.status === 'expired') return result
    const changes = result.changes.filter((c) => readableBy(c, user))
    return { ...result, changes: user?.seen ? changes.map((c) => this.#seenAs(c, user)) : changes }
  }

  #seenAs(c: Change, user: UserScope): Change {
    const seen = c.type === 'append' && this.tables.userSeen(user.principal, c.mailbox, [c.uid])[0]?.seen === true
    return changeSeenAs(c, seen)
  }

  #changesSince(since: Modseq, limit: number): ChangesResult {
    const acc = this.tables.account()
    const oldest = acc.trimmedBelow - 1n
    if (since < oldest) return { status: 'expired', oldest, highest: acc.modseq }
    const page = this.tables.changes(since, acc.modseq, limit + 1)
    if (page.length <= limit) return { status: 'ok', changes: page, highest: acc.modseq, more: false }
    const boundary = (page[limit] as Change).modseq
    let changes = page.slice(0, limit).filter((c) => c.modseq < boundary)
    // one commit larger than `limit`: return it whole
    if (!changes.length) changes = this.tables.changes(since, boundary, Number.MAX_SAFE_INTEGER)
    return { status: 'ok', changes, highest: (changes.at(-1) as Change).modseq, more: true }
  }

  claimRecent(mailbox: MailboxId, through: Uid): Uid {
    this.#mailbox(mailbox)
    const before = this.#recent.get(mailbox) ?? 0
    if (through > before) this.#recent.set(mailbox, through)
    return before
  }

  trimTombstones(before: Modseq): number {
    return this.tables.atomic(() => {
      const acc = this.tables.account()
      if (before <= acc.trimmedBelow) return 0
      const bound = before > acc.modseq + 1n ? acc.modseq + 1n : before
      const n = this.tables.trimChanges(bound)
      this.tables.setAccount({ ...acc, trimmedBelow: bound })
      return n
    })
  }

  blobs(after: string, limit: number): BlobId[] {
    return this.tables.blobs(after, limit)
  }

  /** The 08 §6.1 invariants this engine can see; drivers add their own (SQLite integrity) and blobs are the service's. */
  verify(): VerifyReport {
    const problems: VerifyReport['problems'][number][] = []
    const acc = this.tables.account()
    const boxes = this.tables.mailboxes()
    let storage = 0
    let messages = 0
    const validities = new Set<number>()
    for (const mb of boxes) {
      if (validities.has(mb.uidValidity))
        problems.push({ code: 'uidvalidity-reused', detail: `${mb.uidValidity}`, mailbox: mb.id })
      validities.add(mb.uidValidity)
      if (mb.uidValidity > acc.uidValidity)
        problems.push({ code: 'uidvalidity-counter', detail: `${mb.uidValidity} > ${acc.uidValidity}`, mailbox: mb.id })
      if (mb.highestModseq > acc.modseq || mb.modseq > acc.modseq)
        problems.push({ code: 'modseq-above-account', detail: `${mb.highestModseq}`, mailbox: mb.id })
      for (const parent of ancestorNames(mb.name))
        if (!this.tables.mailboxByName(parent)) problems.push({ code: 'orphan', detail: mb.name, mailbox: mb.id })
      let after = 0
      for (;;) {
        const rows = this.tables.scan(mb.id, after, 1000, false)
        for (const r of rows) {
          messages++
          storage += r.size
          if (r.uid >= mb.uidNext)
            problems.push({ code: 'uid-above-uidnext', detail: `${r.uid}`, mailbox: mb.id, uid: r.uid })
          if (r.modseq > mb.highestModseq)
            problems.push({ code: 'modseq-above-mailbox', detail: `${r.modseq}`, mailbox: mb.id, uid: r.uid })
        }
        if (rows.length < 1000) break
        after = (rows.at(-1) as MessageRow).uid
      }
    }
    if (storage !== acc.storage || messages !== acc.messages)
      problems.push({
        code: 'quota-counters',
        detail: `counted ${messages} messages/${storage} bytes, stored ${acc.messages}/${acc.storage}`,
      })
    let prev = 0n
    for (const c of this.tables.changes(acc.trimmedBelow - 1n, MAX_MODSEQ, Number.MAX_SAFE_INTEGER)) {
      if (c.modseq < prev) problems.push({ code: 'changelog-order', detail: `${c.modseq} after ${prev}` })
      prev = c.modseq
    }
    if (prev > acc.modseq) problems.push({ code: 'changelog-above-account', detail: `${prev}` })
    return { ok: problems.length === 0, problems }
  }
}

/** RFC 5464 entry names are case-insensitive: a client's `/PRIVATE/x` is private too. */
export function isPrivate(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === '/private' || lower.startsWith('/private/')
}

/** RFC 5464 entry names are case-insensitive and live under `/private` or `/shared`. */
export function metadataName(name: string): string {
  const lower = name.toLowerCase()
  if (!/^\/(private|shared)(\/[^/*%\s]+)*$/.test(lower))
    throw new StoreError('STORE_CANNOT', `invalid metadata entry ${JSON.stringify(name)}`)
  return lower
}

/** A row as `MessageMeta` with only the `want`ed fields: what every driver's `meta` returns. */
export function metaOf(r: MessageRow, want: ReadonlySet<MetaField>): MessageMeta {
  const m: Record<string, unknown> = { uid: r.uid }
  if (want.has('flags')) m.flags = r.flags
  if (want.has('modseq')) m.modseq = r.modseq
  if (want.has('internalDate')) m.internalDate = r.internalDate
  if (want.has('saveDate')) m.saveDate = r.saveDate
  if (want.has('size')) m.size = r.size
  if (want.has('blob')) m.blob = r.blob
  if (want.has('ids')) {
    m.emailId = r.emailId
    m.threadId = r.threadId
  }
  const index = r.index
  if (index) {
    if (want.has('envelope')) m.envelope = index.envelope
    if (want.has('bodyStructure')) m.bodyStructure = index.bodyStructure
    if (want.has('preview')) m.preview = index.preview
    if (want.has('sort')) m.sort = index.sort
    if (want.has('thread')) m.thread = index.thread
    if (want.has('index')) m.index = index
  }
  return m as unknown as MessageMeta
}
