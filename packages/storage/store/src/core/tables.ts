import type { BlobId, MailboxId, MessageId, Modseq, PrincipalId, ThreadId, Uid, UidValidity } from '@haraka/core'
import type { MessageIndex } from '@haraka/message-index'
import type { Change } from '../changes.ts'
import type { AclEntry, Flag, SearchQuery, SpecialUse } from '../model.ts'
import type { QueryRow } from '../query.ts'

export interface AccountRow {
  /** The account MODSEQ counter: the last value handed out. */
  readonly modseq: Modseq
  /** The last UIDVALIDITY handed out; never reused (contract 1). */
  readonly uidValidity: UidValidity
  /** Change-log entries below this were trimmed; `changesSince(m)` with `m < trimmedBelow - 1` is expired. */
  readonly trimmedBelow: Modseq
  readonly nextMailbox: number
  /** Quota counters (contract 8). */
  readonly storage: number
  readonly messages: number
}

export interface MailboxRow {
  readonly id: MailboxId
  readonly name: string
  readonly specialUse: readonly SpecialUse[]
  readonly uidValidity: UidValidity
  readonly uidNext: Uid
  readonly highestModseq: Modseq
  /** Modseq of the last name, subscription, special-use or ACL change. */
  readonly modseq: Modseq
  readonly sortOrder: number
}

export interface MessageRow {
  readonly mailbox: MailboxId
  readonly uid: Uid
  readonly emailId: MessageId
  readonly threadId: ThreadId
  readonly blob: BlobId
  readonly size: number
  readonly internalDate: number
  readonly saveDate: number | null
  readonly flags: readonly Flag[]
  readonly modseq: Modseq
  /** Absent when the caller did not ask for it. */
  readonly index?: MessageIndex
}

/** A sharee's own \Seen on one message (docs/reference/sharing.md §4); no row means unseen. */
export interface UserSeenRow {
  readonly uid: Uid
  readonly seen: boolean
  readonly modseq: Modseq
}

export interface MailboxCounts {
  readonly messages: number
  readonly unseen: number
  readonly firstUnseen: Uid | null
  readonly deleted: number
  readonly size: number
  readonly keywords: readonly string[]
}

/**
 * The synchronous storage a `StoreEngine` runs on: rows in, rows out, no semantics. `atomic` runs `fn` as one unit:
 * if it throws, every write it made is undone. The in-memory tables and store-sqlite implement it; a driver whose
 * storage is async (Postgres) implements `AccountDriver` itself.
 */
export interface Tables {
  atomic<T>(fn: () => T): T
  account(): AccountRow
  setAccount(row: AccountRow): void
  mailboxes(): MailboxRow[]
  mailbox(id: MailboxId): MailboxRow | undefined
  mailboxByName(name: string): MailboxRow | undefined
  putMailbox(row: MailboxRow): void
  /** Also removes the mailbox's messages, ACL and metadata, with every principal's per-user rows of it. */
  removeMailbox(id: MailboxId): void
  uids(mailbox: MailboxId): Uint32Array
  /** Ascending UIDs; only those that exist. When `withBody` is false, `index.text.body` may be omitted. */
  messages(mailbox: MailboxId, uids: readonly Uid[], withIndex: boolean, withBody?: boolean): MessageRow[]
  /** Up to `limit` messages with `after` < uid <= `until` (default: no bound), ascending. */
  scan(mailbox: MailboxId, after: Uid, limit: number, withIndex: boolean, until?: Uid, withBody?: boolean): MessageRow[]
  /**
   * One step of a query: messages with uid > `after` that may match `q`, ascending, at most `limit`, each with what
   * `q` reads. A superset is allowed: the engine checks every row with `matchesQuery`. `last` is the highest UID the
   * step covered, null when it reached the end of the mailbox.
   */
  search(
    mailbox: MailboxId,
    q: SearchQuery,
    after: Uid,
    limit: number,
  ): { readonly rows: QueryRow[]; readonly last: Uid | null }
  /** Up to `limit` UIDs with uid > `after` and modseq > `since`, ascending. */
  changedUids(mailbox: MailboxId, since: Modseq, after: Uid, limit: number): Uid[]
  counts(mailbox: MailboxId): MailboxCounts
  insertMessage(row: MessageRow & { readonly index: MessageIndex }): void
  setFlags(mailbox: MailboxId, uid: Uid, flags: readonly Flag[], modseq: Modseq): void
  /** Also removes the message's per-user \Seen rows. */
  deleteMessage(mailbox: MailboxId, uid: Uid): void
  addChange(change: Change): void
  /** Entries with `since < modseq <= until`, in modseq order then insertion order, at most `limit`. */
  changes(since: Modseq, until: Modseq, limit: number): Change[]
  /** UIDs of `expunge` entries for the mailbox with modseq > since. */
  expungedSince(mailbox: MailboxId, since: Modseq): Uid[]
  trimChanges(before: Modseq): number
  subscriptions(): string[]
  setSubscribed(name: string, subscribed: boolean): void
  acl(mailbox: MailboxId): AclEntry[]
  setAcl(mailbox: MailboxId, identifier: string, rights: string | null): void
  metadata(mailbox: MailboxId | null): { readonly name: string; readonly value: Uint8Array }[]
  setMetadata(mailbox: MailboxId | null, name: string, value: Uint8Array | null): void
  /**
   * Per-user state of principals other than the owner (docs/reference/sharing.md §4): \Seen, subscriptions and
   * `/private` metadata. The owner's are the plain columns above.
   */
  userSeen(principal: PrincipalId, mailbox: MailboxId, uids: readonly Uid[]): UserSeenRow[]
  setUserSeen(principal: PrincipalId, mailbox: MailboxId, uid: Uid, seen: boolean, modseq: Modseq): void
  /** Every principal's \Seen rows of these messages: COPY and MOVE carry them along. */
  everyUserSeen(mailbox: MailboxId, uids: readonly Uid[]): (UserSeenRow & { readonly principal: PrincipalId })[]
  /** The mailbox's messages without the principal's \Seen: how many, and the lowest UID. */
  userUnseen(principal: PrincipalId, mailbox: MailboxId): { readonly unseen: number; readonly firstUnseen: Uid | null }
  /** As `changedUids`, over the principal's \Seen rows. */
  userChangedUids(principal: PrincipalId, mailbox: MailboxId, since: Modseq, after: Uid, limit: number): Uid[]
  userSubscriptions(principal: PrincipalId): string[]
  setUserSubscribed(principal: PrincipalId, name: string, subscribed: boolean): void
  userMetadata(
    principal: PrincipalId,
    mailbox: MailboxId | null,
  ): { readonly name: string; readonly value: Uint8Array }[]
  setUserMetadata(principal: PrincipalId, mailbox: MailboxId | null, name: string, value: Uint8Array | null): void
  /** Distinct blob ids > `after`, ascending, at most `limit`. */
  blobs(after: string, limit: number): BlobId[]
}
