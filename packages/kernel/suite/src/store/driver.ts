import type {
  AccountId,
  BlobId,
  Cancellable,
  MailboxId,
  MessageId,
  Modseq,
  PrincipalId,
  ThreadId,
  Uid,
  UidValidity,
} from 'haraka/core'
import type { MessageIndex } from '@haraka/message-index'
import type { ChangesResult } from './changes.ts'
import type {
  AclEntry,
  Flag,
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
} from './model.ts'

/**
 * # Mail store driver contract (08 §6.1)
 *
 * The contract is semantic, not SQL. Every driver (`store-sqlite`, `store-postgres`, in-memory, later ones) must pass
 * the conformance kit unchanged; that is the acceptance test for a driver.
 *
 * 1. **UIDs** are strictly increasing per mailbox and never reused within one UIDVALIDITY. A driver that cannot
 *    guarantee that (e.g. after a restore) bumps UIDVALIDITY; UIDVALIDITY values are never reused per account.
 * 2. **MODSEQ** is one strictly increasing counter per account, allocated in the same atomic commit as the change it
 *    labels. Per-mailbox HIGHESTMODSEQ is the max over that mailbox's changes (RFC 7162 needs only per-mailbox growth).
 * 3. **Atomicity:** each method call is one atomic commit. `copy` with `move: true` is one commit. `setFlags` on a large
 *    set may commit in pages; each page is atomic and has its own MODSEQ, and the result lists every page's UIDs.
 * 4. **Durability:** a call resolves only after its change is durable. Protocol code sends nothing about a change
 *    before the call resolves ("no bytes before COMMIT").
 * 5. **Change log:** every change appends a `Change` in the same commit, ordered by MODSEQ. `changesSince(m)` returns
 *    all changes with modseq > m while the driver holds tombstones back to m, and `expired` otherwise. Tombstones are
 *    trimmed only by `trimTombstones`, on a documented policy.
 * 6. **Reads are paged** (async iterables of bounded pages) and stop when `signal` aborts. No call may hold the event
 *    loop longer than 5 ms (05 §8.3); synchronous drivers run in store processes (08 §6.2).
 * 7. **Blobs:** a row references a blob id only after `BlobStore.commit` resolved for it. Bytes are never rewritten.
 * 8. **Quota counters** change in the same commit as the messages they count.
 * 9. **Flags:** the `\Recent` flag is never stored. Keywords are case-insensitive for matching, case-kept for display.
 * 10. **Errors** are `StoreError` with a code; an error leaves no partial state.
 * 11. **`\Recent` mark** (IMAP4rev1, RFC 3501 §2.3.2): `claimRecent` raises a mailbox's mark to `through` and returns
 *    the mark before, atomically for every process and node that opens the account, so a message is `\Recent` in one
 *    session only. Unlike every other call it need not be durable: after a restart messages may be `\Recent` again.
 */
export interface MailStoreDriver {
  readonly name: string
  readonly capabilities: DriverCapabilities
  /** Opens one account; the account must exist. */
  open(account: AccountId, signal?: Cancellable, opts?: AccountOpenOptions): Promise<AccountDriver>
  createAccount(
    account: AccountId,
    init: { readonly mailboxes: readonly { readonly name: string; readonly specialUse: readonly SpecialUse[] }[] },
    signal?: Cancellable,
  ): Promise<void>
  deleteAccount(account: AccountId, signal?: Cancellable): Promise<void>
  accounts(signal?: Cancellable): AsyncIterable<readonly AccountId[]>
  /** Upgrades the schema from any earlier version; never strands a store (07 §4.4). */
  migrate(signal?: Cancellable): Promise<{ readonly from: number; readonly to: number }>
  close(): Promise<void>
}

/**
 * `perUser`: the account opened for a principal other than its owner (docs/reference/sharing.md §4). Then \Seen (in
 * flags, STORE, APPEND, COPY, status counts, `firstUnseen`, search and the change log), mailbox subscriptions and
 * `/private` metadata entries are that principal's own; each per-user change takes a MODSEQ of the account like any
 * other. Absent: the owner's, which are the plain columns.
 */
export interface AccountOpenOptions {
  readonly perUser?: PrincipalId
  /**
   * With `perUser`: `shared` keeps the owner's \Seen for everyone (a team inbox, `AccountSharingSettings.seen`);
   * subscriptions and `/private` metadata stay per user. Default `per-user`.
   */
  readonly seen?: 'per-user' | 'shared'
}

export type SearchKeyName = SearchQuery extends infer Q ? (Q extends { readonly key: infer K } ? K : never) : never

export interface DriverCapabilities {
  readonly acl: boolean
  readonly metadata: boolean
  /** Can evaluate these SearchQuery keys itself (SQL-side), so the planner sends only text to the SearchIndex. */
  readonly queryKeys: readonly SearchKeyName[]
  readonly sortInDriver: boolean
  /** Driver keeps SAVEDATE (RFC 8514). */
  readonly saveDate: boolean
}

/** A new message as the driver stores it: the blob is already durable and the index is built. */
export interface NewMessage {
  readonly blob: BlobId
  readonly index: MessageIndex
  readonly flags: readonly Flag[]
  readonly internalDate: number
  /** Copies keep the EMAILID; new mail gets one from the driver. */
  readonly emailId?: MessageId
  /** Threading result computed by the store layer from ThreadKeys; null = start a new thread. */
  readonly threadId?: ThreadId | null
  /** Mail delivered to the account, not a client's append: its `append` change carries it (JMAP EmailDelivery). */
  readonly delivered?: boolean
}

/** One raw message for `AccountDriver.appendRaw` (blob write + index + append in one store-process round). */
export interface RawAppendInput {
  readonly raw: Uint8Array
  readonly flags: readonly Flag[]
  readonly internalDate: number
  readonly index?: MessageIndex
  readonly threadId?: ThreadId | null
  readonly delivered?: boolean
}

export interface AccountDriver {
  readonly account: AccountId
  mailboxes(signal?: Cancellable): Promise<readonly MailboxInfo[]>
  status(mailbox: MailboxId, signal?: Cancellable): Promise<MailboxStatus>
  /** Every UID in the mailbox, ascending; 100k UIDs = 400 KB. */
  uids(mailbox: MailboxId, signal?: Cancellable): Promise<Uint32Array>
  meta(
    mailbox: MailboxId,
    uids: UidSet,
    fields: readonly MetaField[],
    signal?: Cancellable,
  ): AsyncIterable<readonly MessageMeta[]>
  /** UIDs changed (flags or appended) after `modseq`, for CONDSTORE FETCH CHANGEDSINCE and QRESYNC. */
  changedUids(mailbox: MailboxId, since: Modseq, signal?: Cancellable): AsyncIterable<readonly Uid[]>
  vanished(mailbox: MailboxId, since: Modseq, within?: UidSet, signal?: Cancellable): Promise<UidSet>
  /** All messages in one commit (MULTIAPPEND, REPLACE, LMTP to one account). */
  append(
    mailbox: MailboxId,
    messages: readonly NewMessage[],
    signal?: Cancellable,
  ): Promise<{ readonly uidValidity: UidValidity; readonly uids: readonly Uid[]; readonly modseq: Modseq }>
  /** Optional combined raw-message append when the driver owns its blob shard. */
  appendRaw?(
    mailbox: MailboxId,
    messages: readonly RawAppendInput[],
    signal?: Cancellable,
  ): Promise<{ readonly uidValidity: UidValidity; readonly uids: readonly Uid[]; readonly modseq: Modseq }>
  setFlags(
    mailbox: MailboxId,
    uids: UidSet,
    change: FlagChange,
    unchangedSince: Modseq | null,
    signal?: Cancellable,
  ): Promise<{ readonly modified: UidSet; readonly failed: UidSet; readonly modseq: Modseq | null }>
  copy(from: MailboxId, uids: UidSet, to: MailboxId, move: boolean, signal?: Cancellable): Promise<CopyResult>
  /** Removes the messages flagged `\Deleted` within `uids` (null = the whole mailbox): EXPUNGE and UID EXPUNGE. */
  expunge(
    mailbox: MailboxId,
    uids: UidSet | null,
    signal?: Cancellable,
  ): Promise<{ readonly expunged: UidSet; readonly modseq: Modseq | null }>
  /** Append + expunge of the old UID in one commit (RFC 8508 REPLACE). */
  replace(
    mailbox: MailboxId,
    old: Uid,
    message: NewMessage,
    signal?: Cancellable,
  ): Promise<{ readonly uid: Uid; readonly modseq: Modseq }>
  query(mailbox: MailboxId | null, q: SearchQuery, signal?: Cancellable): Promise<UidSet | readonly MessageId[]>
  sort(mailbox: MailboxId, keys: readonly SortKey[], within: UidSet, signal?: Cancellable): Promise<Uint32Array>
  createMailbox(
    name: string,
    opts: { readonly specialUse?: readonly SpecialUse[] },
    signal?: Cancellable,
  ): Promise<MailboxInfo>
  renameMailbox(mailbox: MailboxId, name: string, signal?: Cancellable): Promise<MailboxInfo>
  deleteMailbox(mailbox: MailboxId, signal?: Cancellable): Promise<void>
  /** Special-use attributes and JMAP sort order; one commit, one `mailbox-update` change (none for a no-op). */
  updateMailbox(mailbox: MailboxId, patch: MailboxPatch, signal?: Cancellable): Promise<MailboxInfo>
  setSubscribed(name: string, subscribed: boolean, signal?: Cancellable): Promise<void>
  /** Names subscribed but possibly nonexistent (LSUB / LIST (SUBSCRIBED) semantics). */
  subscriptions(signal?: Cancellable): Promise<readonly string[]>
  getAcl(mailbox: MailboxId, signal?: Cancellable): Promise<readonly AclEntry[]>
  setAcl(
    mailbox: MailboxId,
    entry: AclEntry | { readonly identifier: string; readonly rights: null },
    signal?: Cancellable,
  ): Promise<Modseq>
  getMetadata(
    mailbox: MailboxId | null,
    names: readonly string[],
    opts: { readonly depth: 0 | 1 | 'infinity'; readonly maxSize?: number },
    signal?: Cancellable,
  ): Promise<readonly MetadataEntry[]>
  setMetadata(mailbox: MailboxId | null, entries: readonly MetadataEntry[], signal?: Cancellable): Promise<Modseq>
  quota(signal?: Cancellable): Promise<readonly QuotaRoot[]>
  changesSince(since: Modseq, limit: number, signal?: Cancellable): Promise<ChangesResult>
  highestModseq(signal?: Cancellable): Promise<Modseq>
  trimTombstones(before: Modseq, signal?: Cancellable): Promise<number>
  /** Contract 11: raises the mailbox's `\Recent` mark to `through` (0 reads it) and returns the mark before. */
  claimRecent(mailbox: MailboxId, through: Uid, signal?: Cancellable): Promise<Uid>
  /** Blob ids this account references, for GC and verify. */
  blobs(signal?: Cancellable): AsyncIterable<readonly BlobId[]>
  verify(signal?: Cancellable): Promise<VerifyReport>
  close(): Promise<void>
}

export interface MailboxPatch {
  readonly specialUse?: readonly SpecialUse[]
  readonly sortOrder?: number
}

export interface CopyResult {
  readonly uidValidity: UidValidity
  /** RFC 4315 COPYUID: source UID → destination UID. */
  readonly mapping: readonly (readonly [Uid, Uid])[]
  readonly modseq: Modseq
}

export interface VerifyReport {
  readonly ok: boolean
  readonly problems: readonly {
    readonly code: string
    readonly detail: string
    readonly mailbox?: MailboxId
    readonly uid?: Uid
  }[]
}
