import type { BlobId, Cancellable, MailboxId, MessageId, Modseq, ThreadId, Uid } from 'haraka/core'
import type { SortKeys } from '@haraka/message-index'
import type { AccountStore, Change, Flag, MailboxInfo, MessageMeta, MetaField } from '#store'
import { hasFlag, uidSet, uidsOf } from '#store'
import { MethodError } from './errors.ts'

/** One stored copy of an email: IMAP's (mailbox, UID). Copies keep the EMAILID (RFC 8474), so one email has many. */
export interface Copy {
  readonly mailbox: MailboxId
  readonly uid: Uid
  flags: readonly Flag[]
}

export interface EmailRec {
  readonly id: MessageId
  readonly threadId: ThreadId
  readonly blobId: BlobId
  readonly size: number
  readonly receivedAt: number
  readonly sort: SortKeys
  readonly copies: Copy[]
}

/** The types whose state the view tracks from the store change log. */
export type ViewType = 'Mailbox' | 'Email' | 'Thread' | 'EmailDelivery'

export interface Changes {
  readonly oldState: string
  readonly newState: string
  readonly hasMoreChanges: boolean
  readonly created: string[]
  readonly updated: string[]
  readonly destroyed: string[]
}

export interface MailboxChanges extends Changes {
  /** RFC 8621 §2.2: only the counts changed. */
  readonly updatedProperties: string[] | null
}

const FIELDS: readonly MetaField[] = ['flags', 'internalDate', 'size', 'blob', 'ids', 'sort']
const ALL = { ranges: [[1, 0xffff_ffff]] } as const
const CHANGES_PAGE = 1000
/** Changes one /changes call replays; a client further behind gets cannotCalculateChanges and reads afresh. */
export const MAX_CHANGE_WINDOW = 10_000
/** Expunged copies remembered so /changes can name the email a tombstone belonged to. */
const GRAVEYARD_LIMIT = 200_000
export const COUNT_PROPERTIES = ['totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads']

const key = (mailbox: MailboxId, uid: Uid) => `${mailbox}\u0000${uid}`

/** A mailbox whose emails the user may read: a sharing view lists mailboxes with `l` and their `myRights`. */
const readable = (mb: MailboxInfo) => !('myRights' in mb) || String(mb.myRights).includes('r')

interface Tomb {
  readonly email: MessageId
  readonly thread: ThreadId | null
  /** The change that removed the copy (0 for a copy only known from its append). */
  readonly modseq: Modseq
}

/**
 * The account as JMAP sees it: emails keyed by EMAILID with all their copies, threads, mailboxes, built from the
 * store and kept current from its change log (08 §6.4: JMAP state is the log position). One per open account.
 */
export class AccountView {
  readonly store: AccountStore
  modseq: Modseq = 0n
  readonly emails = new Map<MessageId, EmailRec>()
  readonly threads = new Map<ThreadId, Set<MessageId>>()
  readonly byCopy = new Map<string, MessageId>()
  /** Emails having at least one copy in each mailbox, kept in sync by `#add` and `#remove`. */
  readonly byMailbox = new Map<MailboxId, Set<MessageId>>()
  /** Emails per message blob: blob ids are content hashes, so imports and appends of the same bytes share one. */
  readonly byBlob = new Map<BlobId, Set<MessageId>>()
  mailboxes = new Map<MailboxId, MailboxInfo>()
  /** The last change to account-level metadata (the JMAP-only objects) the view has seen. */
  metadataAt: Modseq = 0n
  readonly states: Record<ViewType, Modseq> = { Mailbox: 0n, Email: 0n, Thread: 0n, EmailDelivery: 0n }
  readonly #graveyard = new Map<string, Tomb>()
  readonly #countsCache = new Map<
    MailboxId,
    { totalEmails: number; unreadEmails: number; totalThreads: number; unreadThreads: number }
  >()
  #countsCacheModseq: Modseq = -1n
  #syncing: Promise<void> | null = null
  #built = false
  #builtAt = 0n
  /** The last change that made a mailbox's emails readable or unreadable (an ACL change). */
  #accessChangedAt = 0n

  constructor(store: AccountStore) {
    this.store = store
  }

  #add(meta: MessageMeta, mailbox: MailboxId): void {
    const id = meta.emailId as MessageId
    const k = key(mailbox, meta.uid)
    this.byCopy.set(k, id)
    this.#graveyard.delete(k)
    let boxSet = this.byMailbox.get(mailbox)
    if (!boxSet) {
      boxSet = new Set()
      this.byMailbox.set(mailbox, boxSet)
    }
    boxSet.add(id)
    this.#countsCache.clear()
    const copy: Copy = { mailbox, uid: meta.uid, flags: meta.flags ?? [] }
    const rec = this.emails.get(id)
    if (rec) {
      const at = rec.copies.findIndex((c) => c.mailbox === mailbox && c.uid === meta.uid)
      if (at < 0) rec.copies.push(copy)
      else rec.copies[at] = copy
      return
    }
    const thread = meta.threadId as ThreadId
    this.emails.set(id, {
      id,
      threadId: thread,
      blobId: meta.blob as BlobId,
      size: meta.size as number,
      receivedAt: meta.internalDate as number,
      sort: meta.sort as SortKeys,
      copies: [copy],
    })
    const members = this.threads.get(thread) ?? new Set()
    members.add(id)
    this.threads.set(thread, members)
    const sharing = this.byBlob.get(meta.blob as BlobId) ?? new Set()
    sharing.add(id)
    this.byBlob.set(meta.blob as BlobId, sharing)
  }

  #remove(mailbox: MailboxId, uid: Uid, modseq: Modseq): void {
    const k = key(mailbox, uid)
    const id = this.byCopy.get(k)
    if (!id) return
    this.byCopy.delete(k)
    this.#countsCache.clear()
    const rec = this.emails.get(id) as EmailRec
    this.#bury(k, { email: id, thread: rec.threadId, modseq })
    rec.copies.splice(
      rec.copies.findIndex((c) => c.mailbox === mailbox && c.uid === uid),
      1,
    )
    if (!rec.copies.some((c) => c.mailbox === mailbox)) {
      const boxSet = this.byMailbox.get(mailbox)
      if (boxSet) {
        boxSet.delete(id)
        if (!boxSet.size) this.byMailbox.delete(mailbox)
      }
    }
    if (rec.copies.length) return
    this.emails.delete(id)
    const members = this.threads.get(rec.threadId) as Set<MessageId>
    members.delete(id)
    if (!members.size) this.threads.delete(rec.threadId)
    const sharing = this.byBlob.get(rec.blobId) as Set<MessageId>
    sharing.delete(id)
    if (!sharing.size) this.byBlob.delete(rec.blobId)
  }

  /** Junk and Trash: a delivery there is mail the user does not want to be woken for. */
  #unwanted(mailbox: MailboxId): boolean {
    const use = this.mailboxes.get(mailbox)?.specialUse ?? []
    return use.includes('\\Junk') || use.includes('\\Trash')
  }

  #bury(k: string, tomb: Tomb): void {
    this.#graveyard.set(k, tomb)
    if (this.#graveyard.size > GRAVEYARD_LIMIT) this.#graveyard.delete(this.#graveyard.keys().next().value as string)
  }

  async #load(mailbox: MailboxId, uids: Iterable<Uid> | null, signal?: Cancellable): Promise<void> {
    const set = uids === null ? ALL : uidSet(uids)
    if (!set.ranges.length) return
    for await (const page of this.store.fetchMeta(mailbox, set, FIELDS, {}, signal))
      for (const meta of page) this.#add(meta, mailbox)
  }

  /**
   * Loads every mailbox, starting the log position at the highest MODSEQ the mailboxes show; changes after it (and
   * account-level ones such as metadata) are replayed by the catch-up, which is idempotent.
   */
  async #build(signal?: Cancellable): Promise<void> {
    let start = 0n
    for (const mb of await this.store.mailboxes(signal)) {
      const status = readable(mb) ? await this.store.status(mb.id, signal) : null
      for (const m of [mb.modseq, status?.highestModseq ?? 0n]) if (m > start) start = m
    }
    this.modseq = start
    for (const mb of await this.store.mailboxes(signal)) {
      this.mailboxes.set(mb.id, mb)
      if (readable(mb)) await this.#load(mb.id, null, signal)
    }
    for (const t of Object.keys(this.states) as ViewType[]) this.states[t] = this.modseq
    // metadata may have changed before the log position the view starts at
    this.metadataAt = this.modseq
    this.#builtAt = this.modseq
    this.#built = true
  }

  /** Brings the view up to the store's current change-log position. Calls are serialised. */
  sync(signal?: Cancellable): Promise<void> {
    const run = async () => {
      if (!this.#built) await this.#build(signal)
      await this.#catchUp(signal)
    }
    const next = (this.#syncing ?? Promise.resolve()).then(run, run)
    // The caller gets `next` and its error; the stored tail must never reject, or an aborted request becomes an
    // unhandled rejection that ends the process.
    const tail: Promise<void> = next.then(
      () => {
        if (this.#syncing === tail) this.#syncing = null
      },
      () => {
        if (this.#syncing === tail) this.#syncing = null
      },
    )
    this.#syncing = tail
    return next
  }

  async #rebuild(signal?: Cancellable): Promise<void> {
    for (const [k, id] of this.byCopy)
      this.#bury(k, { email: id, thread: this.emails.get(id)?.threadId ?? null, modseq: this.modseq })
    this.emails.clear()
    this.threads.clear()
    this.byCopy.clear()
    this.byMailbox.clear()
    this.byBlob.clear()
    this.#countsCache.clear()
    this.mailboxes.clear()
    this.#built = false
    await this.#build(signal)
  }

  async #catchUp(signal?: Cancellable): Promise<void> {
    for (;;) {
      const page = await this.store.changesSince(this.modseq, CHANGES_PAGE, signal)
      if (page.status === 'expired') {
        await this.#rebuild(signal)
        continue
      }
      if (!page.changes.length) {
        if (page.highest > this.modseq) this.modseq = page.highest
        return
      }
      await this.#apply(page.changes, signal)
      this.modseq = (page.changes.at(-1) as Change).modseq
      if (!page.more) return
    }
  }

  async #apply(changes: readonly Change[], signal?: Cancellable): Promise<void> {
    const refetch = new Map<MailboxId, Set<Uid>>()
    let mailboxesChanged = false
    const mark = (types: readonly ViewType[], modseq: Modseq) => {
      for (const t of types) this.states[t] = modseq
    }
    for (const c of changes) {
      switch (c.type) {
        case 'append': {
          const uids = refetch.get(c.mailbox) ?? new Set()
          uids.add(c.uid)
          refetch.set(c.mailbox, uids)
          this.#bury(key(c.mailbox, c.uid), { email: c.emailId, thread: null, modseq: 0n })
          mark(['Email', 'Thread', 'Mailbox'], c.modseq)
          // EmailDelivery wakes a phone (RFC 8621 §1.5): only mail delivered somewhere worth looking moves it.
          if (c.delivered && !this.#unwanted(c.mailbox)) mark(['EmailDelivery'], c.modseq)
          break
        }
        case 'flags': {
          const uids = refetch.get(c.mailbox) ?? new Set()
          for (const uid of uidsOf(c.uids)) if (this.byCopy.has(key(c.mailbox, uid))) uids.add(uid)
          refetch.set(c.mailbox, uids)
          mark(['Email', 'Mailbox'], c.modseq)
          break
        }
        case 'expunge':
          for (const uid of uidsOf(c.uids)) {
            this.#remove(c.mailbox, uid, c.modseq)
            refetch.get(c.mailbox)?.delete(uid)
          }
          mark(['Email', 'Thread', 'Mailbox'], c.modseq)
          break
        case 'mailbox-delete':
          for (const k of [...this.byCopy.keys()])
            if (k.startsWith(`${c.mailbox}\u0000`))
              this.#remove(c.mailbox, Number(k.slice(k.indexOf('\u0000') + 1)), c.modseq)
          for (const [k, t] of this.#graveyard)
            if (t.modseq === 0n && k.startsWith(`${c.mailbox}\u0000`))
              this.#graveyard.set(k, { ...t, modseq: c.modseq })
          refetch.delete(c.mailbox)
          mailboxesChanged = true
          mark(['Mailbox', 'Email', 'Thread'], c.modseq)
          break
        case 'metadata':
          if (c.mailbox !== null) mark(['Mailbox'], c.modseq)
          else this.metadataAt = c.modseq
          break
        default:
          mailboxesChanged = true
          mark(['Mailbox'], c.modseq)
      }
    }
    if (mailboxesChanged) {
      const of = (type: Change['type']) => new Set(changes.flatMap((c) => (c.type === type ? [c.mailbox] : [])))
      await this.#reloadMailboxes(
        changes.at(-1)?.modseq ?? this.modseq,
        of('mailbox-create'),
        of('mailbox-delete'),
        signal,
      )
    }
    for (const [mailbox, uids] of refetch) {
      const mb = this.mailboxes.get(mailbox)
      if (mb && readable(mb)) await this.#load(mailbox, uids, signal)
    }
  }

  /**
   * Re-reads the mailbox list. A shared mailbox can become readable or unreadable without a message change (a grant or
   * revocation): its copies are loaded or dropped, and Email/Thread changes across that point cannot be calculated.
   */
  async #reloadMailboxes(
    modseq: Modseq,
    created: ReadonlySet<MailboxId | null>,
    deleted: ReadonlySet<MailboxId | null>,
    signal?: Cancellable,
  ): Promise<void> {
    const before = this.mailboxes
    this.mailboxes = new Map((await this.store.mailboxes(signal)).map((m) => [m.id, m]))
    for (const [id, old] of before) {
      const now = this.mailboxes.get(id)
      if (deleted.has(id) || !readable(old) || (now && readable(now))) continue
      for (const k of [...this.byCopy.keys()])
        if (k.startsWith(`${id}\u0000`)) this.#remove(id, Number(k.slice(k.indexOf('\u0000') + 1)), modseq)
      this.#accessChangedAt = modseq
    }
    for (const [id, mb] of this.mailboxes) {
      const old = before.get(id)
      // new mailboxes fill through their appends; one that became readable brings emails the log never announced
      if (created.has(id) || (old && readable(old)) || !readable(mb)) continue
      await this.#load(id, null, signal)
      this.#accessChangedAt = modseq
    }
  }

  keywordsOf(rec: EmailRec): Set<string> {
    const out = new Set<string>()
    for (const copy of rec.copies) for (const f of copy.flags) out.add(f)
    return out
  }

  /** RFC 8621 §2: neither `$seen` nor `$draft`. */
  isUnread(rec: EmailRec): boolean {
    return !rec.copies.some((c) => hasFlag(c.flags, '\\Seen') || hasFlag(c.flags, '\\Draft'))
  }

  /** Emails of a thread, oldest first (RFC 8621 §3). */
  threadEmails(thread: ThreadId): EmailRec[] {
    return [...(this.threads.get(thread) ?? [])]
      .map((id) => this.emails.get(id) as EmailRec)
      .toSorted((a, b) => a.receivedAt - b.receivedAt || (a.id < b.id ? -1 : 1))
  }

  mailboxCounts(mailbox: MailboxId): {
    totalEmails: number
    unreadEmails: number
    totalThreads: number
    unreadThreads: number
  } {
    if (this.#countsCacheModseq !== this.modseq) {
      this.#countsCache.clear()
      this.#countsCacheModseq = this.modseq
    }
    const cached = this.#countsCache.get(mailbox)
    if (cached) return cached
    const emails = this.byMailbox.get(mailbox)
    if (!emails?.size) {
      const empty = { totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0 }
      this.#countsCache.set(mailbox, empty)
      return empty
    }
    const threads = new Set<ThreadId>()
    const unreadThreads = new Set<ThreadId>()
    let unread = 0
    for (const id of emails) {
      const rec = this.emails.get(id) as EmailRec
      threads.add(rec.threadId)
      if (this.isUnread(rec)) {
        unread++
        unreadThreads.add(rec.threadId)
      }
    }
    const result = {
      totalEmails: emails.size,
      unreadEmails: unread,
      totalThreads: threads.size,
      unreadThreads: unreadThreads.size,
    }
    this.#countsCache.set(mailbox, result)
    return result
  }

  async #window(since: Modseq, signal?: Cancellable): Promise<Change[]> {
    const out: Change[] = []
    let at = since
    while (at < this.modseq) {
      const page = await this.store.changesSince(at, CHANGES_PAGE, signal)
      if (page.status === 'expired') throw new MethodError('cannotCalculateChanges', 'the change log was trimmed')
      for (const c of page.changes) if (c.modseq <= this.modseq) out.push(c)
      if (out.length > MAX_CHANGE_WINDOW)
        throw new MethodError('cannotCalculateChanges', 'too many changes since this state; get the objects again')
      if (!page.more) break
      at = (page.changes.at(-1) as Change).modseq
    }
    return out
  }

  #checkSince(since: Modseq | null): Modseq {
    if (since === null || since > this.modseq) throw new MethodError('cannotCalculateChanges', 'unknown state')
    return since
  }

  /** Copies the given mailbox lost when it was deleted at `modseq`. */
  #deletedWith(mailbox: MailboxId, modseq: Modseq): string[] {
    if (modseq <= this.#builtAt)
      throw new MethodError('cannotCalculateChanges', 'a mailbox was deleted before this server loaded the account')
    const prefix = `${mailbox}\u0000`
    return [...this.#graveyard].filter(([k, t]) => k.startsWith(prefix) && t.modseq === modseq).map(([k]) => k)
  }

  #resolve(k: string, appended: ReadonlyMap<string, MessageId>): Tomb | null {
    const id = appended.get(k) ?? this.byCopy.get(k)
    const tomb = this.#graveyard.get(k)
    if (id) return { email: id, thread: this.emails.get(id)?.threadId ?? tomb?.thread ?? null, modseq: 0n }
    return tomb ?? null
  }

  /**
   * Replays the store change log after `since` (RFC 8620 §5.2). An email existed at `since` when one of its copies
   * was not appended inside the window; it exists at the cut when a copy is live after replaying up to the cut.
   */
  async #emailWindow(since: Modseq, max: number | null, signal?: Cancellable) {
    const window = await this.#window(since, signal)
    // copies the window names: appends, and tombstones that carry their EMAILIDs
    const appended = new Map<string, MessageId>()
    const named = new Map<string, MessageId>()
    for (const c of window) {
      if (c.type === 'append') appended.set(key(c.mailbox, c.uid), c.emailId)
      else if ((c.type === 'expunge' || c.type === 'mailbox-delete') && c.uids && c.emailIds) {
        const ids = c.emailIds
        for (const [i, uid] of [...uidsOf(c.uids)].entries()) named.set(key(c.mailbox, uid), ids[i] as MessageId)
      }
    }
    const known = new Map([...named, ...appended])
    const must = (k: string): Tomb => {
      const t = this.#resolve(k, known)
      if (!t) throw new MethodError('cannotCalculateChanges', 'a removed message can no longer be identified')
      return t
    }
    const removed = (c: Change): string[] => {
      if (c.type === 'expunge') return [...uidsOf(c.uids)].map((uid) => key(c.mailbox, uid))
      if (c.type === 'mailbox-delete')
        return c.uids ? [...uidsOf(c.uids)].map((uid) => key(c.mailbox, uid)) : this.#deletedWith(c.mailbox, c.modseq)
      return []
    }
    const keysOf = (c: Change): string[] => {
      if (c.type === 'append') return [key(c.mailbox, c.uid)]
      if (c.type === 'flags')
        return [...uidsOf(c.uids)].map((uid) => key(c.mailbox, uid)).filter((k) => this.#resolve(k, known))
      return removed(c)
    }
    // the cut: whole commits, at most `max` distinct emails
    let end = window.length
    let cut = this.modseq
    if (max !== null) {
      const seen = new Set<MessageId>()
      for (let i = 0; i < window.length; ) {
        const modseq = (window[i] as Change).modseq
        let j = i
        while (j < window.length && (window[j] as Change).modseq === modseq) j++
        const group = new Set(seen)
        for (const c of window.slice(i, j)) for (const k of keysOf(c)) group.add(must(k).email)
        if (group.size > max) {
          if (i === 0) throw new MethodError('cannotCalculateChanges', 'one commit changes more than maxChanges')
          end = i
          cut = (window[i - 1] as Change).modseq
          break
        }
        for (const id of group) seen.add(id)
        i = j
      }
    }
    const old = new Map<MessageId, Set<string>>()
    for (const c of window)
      for (const k of removed(c)) {
        if (appended.has(k)) continue
        const id = must(k).email
        const set = old.get(id) ?? new Set()
        set.add(k)
        old.set(id, set)
      }
    const touched = new Map<MessageId, { live: Set<string>; existed: boolean; thread: ThreadId | null }>()
    const touch = (k: string) => {
      const t = must(k)
      let entry = touched.get(t.email)
      if (!entry) {
        const rec = this.emails.get(t.email)
        const live = new Set(old.get(t.email))
        for (const c of rec?.copies ?? []) {
          const ck = key(c.mailbox, c.uid)
          if (!appended.has(ck)) live.add(ck)
        }
        entry = { live, existed: live.size > 0, thread: rec?.threadId ?? t.thread }
        touched.set(t.email, entry)
      }
      return entry
    }
    for (const c of window.slice(0, end)) {
      if (c.type === 'append') touch(key(c.mailbox, c.uid)).live.add(key(c.mailbox, c.uid))
      else if (c.type === 'flags') for (const k of keysOf(c)) touch(k)
      else for (const k of removed(c)) touch(k).live.delete(k)
    }
    // emails first touched after the cut are as they were at `since`: thread membership at the cut needs them
    const early = new Set(touched.keys())
    for (const c of window.slice(end)) for (const k of keysOf(c)) touch(k)
    return { cut, hasMore: end < window.length, touched, early }
  }

  /** RFC 8620 §5.2 for Email and Thread. */
  async changes(type: 'Email' | 'Thread', sinceState: Modseq | null, max: number | null, signal?: Cancellable) {
    const since = this.#checkSince(sinceState)
    if (this.#accessChangedAt > since)
      throw new MethodError('cannotCalculateChanges', 'access to a mailbox changed; get the emails again')
    const empty = { created: [] as string[], updated: [] as string[], destroyed: [] as string[] }
    if (since >= this.states[type])
      return { oldState: String(since), newState: String(since), hasMoreChanges: false, ...empty }
    const { cut, hasMore, touched, early } = await this.#emailWindow(since, max, signal)
    const classify = (id: string, existed: boolean, exists: boolean) => {
      if (existed && exists) empty.updated.push(id)
      else if (exists) empty.created.push(id)
      else if (existed) empty.destroyed.push(id)
    }
    if (type === 'Email')
      for (const id of early) classify(id, touched.get(id)?.existed === true, !!touched.get(id)?.live.size)
    else {
      // a thread changes when it gains or loses an email; untouched members existed throughout
      const threads = new Map<ThreadId, { existed: boolean; exists: boolean; changed: boolean }>()
      for (const [id, e] of touched) {
        if (e.thread === null) {
          // an email removed before this process loaded the account: its thread is unknown
          if (e.existed) throw new MethodError('cannotCalculateChanges', 'a removed email has an unknown thread')
          continue
        }
        const exists = early.has(id) ? e.live.size > 0 : e.existed
        const others = [...(this.threads.get(e.thread) ?? [])].some((m) => !touched.has(m))
        const t = threads.get(e.thread) ?? { existed: others, exists: others, changed: false }
        t.existed ||= e.existed
        t.exists ||= exists
        t.changed ||= e.existed !== exists
        threads.set(e.thread, t)
      }
      for (const [id, t] of threads) if (t.changed) classify(id, t.existed, t.exists)
    }
    return {
      oldState: String(since),
      newState: String(hasMore ? cut : this.states[type]),
      hasMoreChanges: hasMore,
      ...empty,
    } satisfies Changes
  }

  /**
   * The other mailboxes whose counts a copy change moves: an email is unread only while no copy is seen, so a flag,
   * append or expunge on one copy changes the unread counts of every mailbox holding another copy.
   */
  #countsMoved(c: Change): MailboxId[] {
    if (c.type !== 'append' && c.type !== 'flags' && c.type !== 'expunge') return []
    const out = new Set<MailboxId>()
    for (const uid of c.type === 'append' ? [c.uid] : uidsOf(c.uids)) {
      const k = key(c.mailbox, uid)
      const id = this.byCopy.get(k) ?? this.#graveyard.get(k)?.email
      for (const copy of (id && this.emails.get(id)?.copies) || [])
        if (copy.mailbox !== c.mailbox) out.add(copy.mailbox)
    }
    return [...out]
  }

  /** RFC 8621 §2.2 Mailbox/changes; whole commits, at most `max` mailboxes. */
  async mailboxChanges(sinceState: Modseq | null, max: number | null, signal?: Cancellable): Promise<MailboxChanges> {
    const since = this.#checkSince(sinceState)
    if (since >= this.states.Mailbox)
      return {
        oldState: String(since),
        newState: String(since),
        hasMoreChanges: false,
        created: [],
        updated: [],
        destroyed: [],
        updatedProperties: null,
      }
    const window = (await this.#window(since, signal)).filter((c) => c.mailbox !== null)
    const created = new Set<MailboxId>()
    const deleted = new Set<MailboxId>()
    const touched = new Map<MailboxId, boolean>()
    // a mailbox that holds a copy now may have been created after the change being replayed
    const born = new Map<MailboxId, Modseq>()
    for (const c of window) if (c.type === 'mailbox-create') born.set(c.mailbox, c.modseq)
    let hasMore = false
    let cut = this.states.Mailbox
    for (let i = 0; i < window.length; ) {
      const modseq = (window[i] as Change).modseq
      let j = i
      while (j < window.length && (window[j] as Change).modseq === modseq) j++
      const group = window
        .slice(i, j)
        .map((c) => ({ c, counts: this.#countsMoved(c).filter((m) => (born.get(m) ?? 0n) <= c.modseq) }))
      const ids = new Set([...touched.keys(), ...group.flatMap(({ c, counts }) => [c.mailbox as MailboxId, ...counts])])
      if (max !== null && ids.size > max) {
        if (i === 0) throw new MethodError('cannotCalculateChanges', 'one commit changes more than maxChanges')
        hasMore = true
        cut = (window[i - 1] as Change).modseq
        break
      }
      for (const { c, counts } of group) {
        const mailbox = c.mailbox as MailboxId
        if (c.type === 'mailbox-create') created.add(mailbox)
        if (c.type === 'mailbox-delete') deleted.add(mailbox)
        const countsOnly = c.type === 'append' || c.type === 'flags' || c.type === 'expunge'
        touched.set(mailbox, (touched.get(mailbox) ?? true) && countsOnly)
        for (const m of counts) if (!touched.has(m)) touched.set(m, true)
      }
      i = j
    }
    const out = { created: [] as string[], updated: [] as string[], destroyed: [] as string[] }
    let countsOnly = true
    for (const [id, onlyCounts] of touched) {
      const made = created.has(id)
      const gone = deleted.has(id)
      if (made && !gone) out.created.push(id)
      else if (gone && !made) out.destroyed.push(id)
      else if (!made && !gone) {
        out.updated.push(id)
        countsOnly &&= onlyCounts
      }
    }
    return {
      oldState: String(since),
      newState: String(cut),
      hasMoreChanges: hasMore,
      ...out,
      updatedProperties: out.updated.length && countsOnly ? COUNT_PROPERTIES : null,
    }
  }
}
