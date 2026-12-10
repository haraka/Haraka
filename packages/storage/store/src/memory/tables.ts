import type { BlobId, MailboxId, Modseq, PrincipalId, Uid } from '@haraka/core'
import type { MessageIndex } from '@haraka/message-index'
import type { Change } from '../changes.ts'
import type { AccountRow, MailboxCounts, MailboxRow, MessageRow, Tables, UserSeenRow } from '../core/tables.ts'
import { hasFlag, keywordsOf } from '../flags.ts'
import type { AclEntry, Flag, SearchQuery } from '../model.ts'
import { needsIndex } from '../query.ts'

type StoredMessage = MessageRow & { readonly index: MessageIndex }

const withoutIndex = ({ index: _, ...row }: StoredMessage): MessageRow => row

export const INITIAL_ACCOUNT: AccountRow = {
  modseq: 0n,
  uidValidity: 0,
  trimmedBelow: 1n,
  nextMailbox: 1,
  storage: 0,
  messages: 0,
}

/**
 * `Tables` in plain maps. `atomic` keeps an undo journal: every write records its inverse, and a throw replays the
 * journal backwards. Rows are immutable objects, so handing them out needs no copy.
 */
export class MemoryTables implements Tables {
  #account: AccountRow = INITIAL_ACCOUNT
  readonly #mailboxes = new Map<MailboxId, MailboxRow>()
  readonly #messages = new Map<MailboxId, Map<Uid, StoredMessage>>()
  #changes: Change[] = []
  readonly #subscriptions = new Set<string>()
  readonly #acl = new Map<MailboxId, Map<string, string>>()
  readonly #metadata = new Map<MailboxId | null, Map<string, Uint8Array>>()
  /** Per-user rows, keyed by principal then `mailbox\u0000uid` (seen), name (subscriptions), `mailbox\u0000name`. */
  readonly #userSeen = new Map<PrincipalId, Map<string, UserSeenRow>>()
  readonly #userSubs = new Map<PrincipalId, Set<string>>()
  readonly #userMeta = new Map<PrincipalId, Map<string, Uint8Array>>()
  #journal: (() => void)[] | null = null
  /** Each mailbox's UIDs, ascending, built on demand; dropped by every insert, delete and rollback. */
  readonly #sorted = new Map<MailboxId, Uint32Array>()

  #undo(fn: () => void): void {
    this.#journal?.push(fn)
  }

  #put<K, V>(map: Map<K, V>, key: K, value: V | undefined): void {
    const had = map.has(key)
    const old = map.get(key)
    this.#undo(() => (had ? map.set(key, old as V) : map.delete(key)))
    if (value === undefined) map.delete(key)
    else map.set(key, value)
  }

  atomic<T>(fn: () => T): T {
    if (this.#journal) return fn()
    const journal: (() => void)[] = []
    this.#journal = journal
    try {
      const result = fn()
      this.#journal = null
      return result
    } catch (err) {
      this.#journal = null
      for (const undo of journal.reverse()) undo()
      this.#sorted.clear()
      throw err
    }
  }

  account(): AccountRow {
    return this.#account
  }

  setAccount(row: AccountRow): void {
    const old = this.#account
    this.#undo(() => (this.#account = old))
    this.#account = row
  }

  mailboxes(): MailboxRow[] {
    return [...this.#mailboxes.values()]
  }

  mailbox(id: MailboxId): MailboxRow | undefined {
    return this.#mailboxes.get(id)
  }

  mailboxByName(name: string): MailboxRow | undefined {
    for (const row of this.#mailboxes.values()) if (row.name === name) return row
    return undefined
  }

  putMailbox(row: MailboxRow): void {
    this.#put(this.#mailboxes, row.id, row)
    if (!this.#messages.has(row.id)) this.#put(this.#messages, row.id, new Map())
  }

  removeMailbox(id: MailboxId): void {
    this.#sorted.delete(id)
    this.#put(this.#mailboxes, id, undefined)
    this.#put(this.#messages, id, undefined)
    this.#put(this.#acl, id, undefined)
    this.#put(this.#metadata, id, undefined)
    for (const rows of this.#userSeen.values())
      for (const key of rows.keys()) if (key.startsWith(`${id}\u0000`)) this.#put(rows, key, undefined)
    for (const rows of this.#userMeta.values())
      for (const key of rows.keys()) if (key.startsWith(`${id}\u0000`)) this.#put(rows, key, undefined)
  }

  #box(id: MailboxId): Map<Uid, StoredMessage> {
    return this.#messages.get(id) as Map<Uid, StoredMessage>
  }

  /** Map order is UID order: inserts only ever take UIDNEXT, and an undone delete re-sorts. */
  #uids(id: MailboxId): Uint32Array {
    let uids = this.#sorted.get(id)
    if (!uids) {
      uids = Uint32Array.from(this.#box(id).keys())
      this.#sorted.set(id, uids)
    }
    return uids
  }

  uids(id: MailboxId): Uint32Array {
    return this.#uids(id).slice()
  }

  messages(id: MailboxId, uids: readonly Uid[], withIndex: boolean): MessageRow[] {
    const box = this.#box(id)
    const out: MessageRow[] = []
    for (const uid of uids) {
      const row = box.get(uid)
      if (row) out.push(withIndex ? row : withoutIndex(row))
    }
    return out
  }

  scan(id: MailboxId, after: Uid, limit: number, withIndex: boolean, until = Number.POSITIVE_INFINITY): MessageRow[] {
    const uids = this.#uids(id)
    const box = this.#box(id)
    let lo = 0
    let hi = uids.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if ((uids[mid] as number) <= after) lo = mid + 1
      else hi = mid
    }
    const out: MessageRow[] = []
    for (let i = lo; i < uids.length && out.length < limit && (uids[i] as number) <= until; i++) {
      const row = box.get(uids[i] as number) as StoredMessage
      out.push(withIndex ? row : withoutIndex(row))
    }
    return out
  }

  search(id: MailboxId, q: SearchQuery, after: Uid, limit: number) {
    const rows = this.scan(id, after, limit, needsIndex(q))
    return { rows, last: rows.length < limit ? null : (rows.at(-1) as MessageRow).uid }
  }

  changedUids(id: MailboxId, since: Modseq, after: Uid, limit: number): Uid[] {
    const out: Uid[] = []
    for (const row of this.#box(id).values()) {
      if (out.length === limit) break
      if (row.uid > after && row.modseq > since) out.push(row.uid)
    }
    return out
  }

  counts(id: MailboxId): MailboxCounts {
    let unseen = 0
    let firstUnseen: Uid | null = null
    let deleted = 0
    let size = 0
    const keywords = new Map<string, string>()
    const box = this.#box(id)
    for (const row of box.values()) {
      if (!hasFlag(row.flags, '\\Seen')) {
        unseen++
        firstUnseen ??= row.uid
      }
      if (hasFlag(row.flags, '\\Deleted')) deleted++
      size += row.size
      for (const k of keywordsOf(row.flags)) if (!keywords.has(k.toLowerCase())) keywords.set(k.toLowerCase(), k)
    }
    return { messages: box.size, unseen, firstUnseen, deleted, size, keywords: [...keywords.values()] }
  }

  insertMessage(row: StoredMessage): void {
    this.#sorted.delete(row.mailbox)
    this.#put(this.#box(row.mailbox), row.uid, row)
  }

  setFlags(id: MailboxId, uid: Uid, flags: readonly Flag[], modseq: Modseq): void {
    const box = this.#box(id)
    this.#put(box, uid, { ...(box.get(uid) as StoredMessage), flags, modseq })
  }

  deleteMessage(id: MailboxId, uid: Uid): void {
    const box = this.#box(id)
    const row = box.get(uid) as StoredMessage
    for (const rows of this.#userSeen.values()) this.#put(rows, `${id}\u0000${uid}`, undefined)
    box.delete(uid)
    this.#sorted.delete(id)
    this.#undo(() => {
      box.set(uid, row)
      const sorted = [...box.entries()].sort((a, b) => a[0] - b[0])
      box.clear()
      for (const [k, v] of sorted) box.set(k, v)
    })
  }

  addChange(change: Change): void {
    const n = this.#changes.length
    this.#undo(() => this.#changes.splice(n))
    this.#changes.push(change)
  }

  changes(since: Modseq, until: Modseq, limit: number): Change[] {
    const out: Change[] = []
    for (const c of this.#changes) {
      if (out.length === limit) break
      if (c.modseq > since && c.modseq <= until) out.push(c)
    }
    return out
  }

  expungedSince(id: MailboxId, since: Modseq): Uid[] {
    const out: Uid[] = []
    for (const c of this.#changes)
      if (c.type === 'expunge' && c.mailbox === id && c.modseq > since)
        for (const [first, last] of c.uids.ranges) for (let u = first; u <= last; u++) out.push(u)
    return out
  }

  trimChanges(before: Modseq): number {
    const old = this.#changes
    this.#undo(() => (this.#changes = old))
    this.#changes = old.filter((c) => c.modseq >= before)
    return old.length - this.#changes.length
  }

  subscriptions(): string[] {
    return [...this.#subscriptions]
  }

  setSubscribed(name: string, subscribed: boolean): void {
    const had = this.#subscriptions.has(name)
    this.#undo(() => (had ? this.#subscriptions.add(name) : this.#subscriptions.delete(name)))
    if (subscribed) this.#subscriptions.add(name)
    else this.#subscriptions.delete(name)
  }

  acl(id: MailboxId): AclEntry[] {
    return [...(this.#acl.get(id) ?? [])].map(([identifier, rights]) => ({ identifier, rights }))
  }

  setAcl(id: MailboxId, identifier: string, rights: string | null): void {
    const entries = new Map(this.#acl.get(id))
    if (rights === null) entries.delete(identifier)
    else entries.set(identifier, rights)
    this.#put(this.#acl, id, entries)
  }

  metadata(id: MailboxId | null): { readonly name: string; readonly value: Uint8Array }[] {
    return [...(this.#metadata.get(id) ?? [])].map(([name, value]) => ({ name, value }))
  }

  setMetadata(id: MailboxId | null, name: string, value: Uint8Array | null): void {
    const entries = new Map(this.#metadata.get(id))
    if (value === null) entries.delete(name)
    else entries.set(name, value.slice())
    this.#put(this.#metadata, id, entries)
  }

  #userMap<V>(map: Map<PrincipalId, Map<string, V>>, principal: PrincipalId): Map<string, V> {
    let rows = map.get(principal)
    if (!rows) {
      rows = new Map()
      map.set(principal, rows)
    }
    return rows
  }

  userSeen(principal: PrincipalId, mailbox: MailboxId, uids: readonly Uid[]): UserSeenRow[] {
    const rows = this.#userSeen.get(principal)
    return uids.flatMap((uid) => rows?.get(`${mailbox}\u0000${uid}`) ?? [])
  }

  setUserSeen(principal: PrincipalId, mailbox: MailboxId, uid: Uid, seen: boolean, modseq: Modseq): void {
    this.#put(this.#userMap(this.#userSeen, principal), `${mailbox}\u0000${uid}`, { uid, seen, modseq })
  }

  everyUserSeen(mailbox: MailboxId, uids: readonly Uid[]) {
    return [...this.#userSeen.keys()].flatMap((principal) =>
      this.userSeen(principal, mailbox, uids).map((r) => ({ ...r, principal })),
    )
  }

  userUnseen(principal: PrincipalId, mailbox: MailboxId) {
    let unseen = 0
    let firstUnseen: Uid | null = null
    for (const uid of this.#uids(mailbox)) {
      if (this.#userSeen.get(principal)?.get(`${mailbox}\u0000${uid}`)?.seen) continue
      unseen++
      firstUnseen ??= uid
    }
    return { unseen, firstUnseen }
  }

  userChangedUids(principal: PrincipalId, mailbox: MailboxId, since: Modseq, after: Uid, limit: number): Uid[] {
    return this.userSeen(principal, mailbox, [...this.#uids(mailbox)])
      .filter((r) => r.uid > after && r.modseq > since)
      .map((r) => r.uid)
      .slice(0, limit)
  }

  userSubscriptions(principal: PrincipalId): string[] {
    return [...(this.#userSubs.get(principal) ?? [])]
  }

  setUserSubscribed(principal: PrincipalId, name: string, subscribed: boolean): void {
    let subs = this.#userSubs.get(principal)
    if (!subs) {
      subs = new Set()
      this.#userSubs.set(principal, subs)
    }
    const set = subs
    const had = set.has(name)
    this.#undo(() => (had ? set.add(name) : set.delete(name)))
    if (subscribed) set.add(name)
    else set.delete(name)
  }

  userMetadata(principal: PrincipalId, mailbox: MailboxId | null) {
    const prefix = `${mailbox ?? ''}\u0000`
    return [...(this.#userMeta.get(principal) ?? [])]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ name: key.slice(prefix.length), value }))
  }

  setUserMetadata(principal: PrincipalId, mailbox: MailboxId | null, name: string, value: Uint8Array | null): void {
    this.#put(this.#userMap(this.#userMeta, principal), `${mailbox ?? ''}\u0000${name}`, value?.slice())
  }

  blobs(after: string, limit: number): BlobId[] {
    const ids = new Set<BlobId>()
    for (const box of this.#messages.values()) for (const row of box.values()) if (row.blob > after) ids.add(row.blob)
    return [...ids].sort().slice(0, limit)
  }
}
