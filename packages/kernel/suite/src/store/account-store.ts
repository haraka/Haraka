import type {
  AccountId,
  BaseCtx,
  Cancellable,
  ContextKind,
  MailboxId,
  MessageId,
  Modseq,
  ObserveSpec,
  Protocol,
  SessionId,
  Uid,
  UidValidity,
} from 'haraka/core'
import type { BlobWriter, BlobWriteResult } from './blob.ts'
import type { ChangesResult } from './changes.ts'
import type { AccountOpenOptions, CopyResult, MailboxPatch, VerifyReport } from './driver.ts'
import type {
  AclEntry,
  BlobRange,
  Flag,
  FlagChange,
  MailboxInfo,
  MailboxStatus,
  MessageMeta,
  MetaField,
  MetadataEntry,
  PartRef,
  QresyncParams,
  QuotaRoot,
  SearchQuery,
  SortKey,
  SpecialUse,
  ThreadAlgorithm,
  ThreadTree,
  UidSet,
} from './model.ts'
import type { MailboxSet } from './notifier.ts'
import type { ChangeBeacon } from './changes.ts'

export interface SelectResult {
  readonly info: MailboxStatus
  readonly uids: Uint32Array
  /** QRESYNC: UIDs expunged since the client's modseq. */
  readonly vanished?: UidSet
  /** QRESYNC: messages changed since the client's modseq, paged. */
  readonly changed?: AsyncIterable<readonly MessageMeta[]>
}

export interface AppendInput {
  /** Already committed via `blobWriter()`; the index is built while it streamed. */
  readonly blob: BlobWriteResult
  readonly flags: readonly Flag[]
  readonly internalDate: number
}

/** Who caused a change; carried to the store observe hooks (`message_moved` into Junk feeds spam training). */
export interface ChangeOrigin {
  readonly protocol: Protocol | 'deliver' | 'admin'
  readonly session: SessionId | null
}

/**
 * The store API shared by IMAP, POP3, JMAP and the delivery step (08 §6.5). Built from the four drivers; protocol
 * code never talks to a driver. Every mutating call resolves after commit and after publishing its beacon; a failed
 * publish is reported to `StoreServiceOptions.onPublishError`, not to the caller.
 * Every method rejects with `StoreError`; reads stop on `signal`.
 */
export interface AccountStore {
  readonly account: AccountId
  mailboxes(signal?: Cancellable): Promise<readonly MailboxInfo[]>
  status(mailbox: MailboxId, signal?: Cancellable): Promise<MailboxStatus>
  select(mailbox: MailboxId, opts: { readonly qresync?: QresyncParams }, signal?: Cancellable): Promise<SelectResult>
  fetchMeta(
    mailbox: MailboxId,
    uids: UidSet,
    fields: readonly MetaField[],
    opts: { readonly changedSince?: Modseq },
    signal?: Cancellable,
  ): AsyncIterable<readonly MessageMeta[]>
  /** Raw (or decoded) bytes of a blob range, streamed. */
  openPart(range: BlobRange, signal?: Cancellable): Promise<ReadableStream<Uint8Array>>
  /** CATENATE and URLAUTH: IMAP coordinates → blob range, checked against UIDVALIDITY and rights. */
  resolvePart(ref: PartRef, signal?: Cancellable): Promise<BlobRange>
  /** Planner: driver-side keys + SearchIndex candidates → verify + the post-watermark scan (08 §6.3). */
  search(mailbox: MailboxId, query: SearchQuery, signal?: Cancellable): Promise<UidSet>
  /** MULTISEARCH and JMAP: across mailboxes. */
  searchAccount(
    mailboxes: readonly MailboxId[] | null,
    query: SearchQuery,
    signal?: Cancellable,
  ): Promise<readonly { readonly mailbox: MailboxId; readonly uids: UidSet }[]>
  sort(mailbox: MailboxId, keys: readonly SortKey[], query: SearchQuery, signal?: Cancellable): Promise<Uint32Array>
  thread(mailbox: MailboxId, algorithm: ThreadAlgorithm, query: SearchQuery, signal?: Cancellable): Promise<ThreadTree>
  /** Streams message bytes to the blob store while the message index is built. */
  blobWriter(signal?: Cancellable): BlobWriter
  append(
    mailbox: MailboxId,
    messages: readonly AppendInput[],
    origin: ChangeOrigin,
    signal?: Cancellable,
  ): Promise<{ readonly uidValidity: UidValidity; readonly uids: readonly Uid[]; readonly modseq: Modseq }>
  /**
   * Combined blob write + index + append for local delivery: uses `AccountDriver.appendRaw` (one binary RPC) when
   * available and falls back to `blobWriter()` + `append()` otherwise.
   */
  appendRaw?(
    mailbox: MailboxId,
    messages: readonly { readonly raw: Uint8Array; readonly flags: readonly Flag[]; readonly internalDate: number }[],
    origin: ChangeOrigin,
    signal?: Cancellable,
  ): Promise<{ readonly uidValidity: UidValidity; readonly uids: readonly Uid[]; readonly modseq: Modseq }>
  replace(
    mailbox: MailboxId,
    old: Uid,
    message: AppendInput,
    origin: ChangeOrigin,
    signal?: Cancellable,
  ): Promise<{ readonly uid: Uid; readonly modseq: Modseq }>
  store(
    mailbox: MailboxId,
    uids: UidSet,
    change: FlagChange,
    unchangedSince: Modseq | null,
    origin: ChangeOrigin,
    signal?: Cancellable,
  ): Promise<{ readonly modified: UidSet; readonly failed: UidSet }>
  copy(
    from: MailboxId,
    uids: UidSet,
    to: MailboxId,
    move: boolean,
    origin: ChangeOrigin,
    signal?: Cancellable,
  ): Promise<CopyResult>
  expunge(
    mailbox: MailboxId,
    uids: UidSet | null,
    origin: ChangeOrigin,
    signal?: Cancellable,
  ): Promise<{ readonly expunged: UidSet; readonly modseq: Modseq | null }>
  createMailbox(
    name: string,
    opts: { readonly specialUse?: readonly SpecialUse[] },
    origin: ChangeOrigin,
    signal?: Cancellable,
  ): Promise<MailboxInfo>
  renameMailbox(mailbox: MailboxId, name: string, origin: ChangeOrigin, signal?: Cancellable): Promise<MailboxInfo>
  deleteMailbox(mailbox: MailboxId, origin: ChangeOrigin, signal?: Cancellable): Promise<void>
  /** JMAP Mailbox/set `role` and `sortOrder`; fires `mailbox_changed` with `updated` when something changed. */
  updateMailbox(
    mailbox: MailboxId,
    patch: MailboxPatch,
    origin: ChangeOrigin,
    signal?: Cancellable,
  ): Promise<MailboxInfo>
  subscribe(name: string, subscribed: boolean, signal?: Cancellable): Promise<void>
  subscriptions(signal?: Cancellable): Promise<readonly string[]>
  getAcl(mailbox: MailboxId, signal?: Cancellable): Promise<readonly AclEntry[]>
  setAcl(
    mailbox: MailboxId,
    entry: AclEntry | { readonly identifier: string; readonly rights: null },
    signal?: Cancellable,
  ): Promise<void>
  /** RFC 4314 MYRIGHTS for the authenticated principal. */
  myRights(mailbox: MailboxId, signal?: Cancellable): Promise<string>
  getMetadata(
    mailbox: MailboxId | null,
    names: readonly string[],
    opts: { readonly depth: 0 | 1 | 'infinity'; readonly maxSize?: number },
    signal?: Cancellable,
  ): Promise<readonly MetadataEntry[]>
  /** Resolves with the commit's MODSEQ. */
  setMetadata(mailbox: MailboxId | null, entries: readonly MetadataEntry[], signal?: Cancellable): Promise<Modseq>
  quota(signal?: Cancellable): Promise<readonly QuotaRoot[]>
  changesSince(modseq: Modseq, limit: number, signal?: Cancellable): Promise<ChangesResult>
  /** Beacons for this account; see Notifier. */
  watch(set: MailboxSet, listener: (beacon: ChangeBeacon) => void, signal?: Cancellable): () => void
  emailIds(mailbox: MailboxId, uids: UidSet, signal?: Cancellable): Promise<ReadonlyMap<Uid, MessageId>>
  /** IMAP4rev1 `\Recent`: raises the mailbox's mark to `through` (0 reads it), returns the mark before (contract 11). */
  claimRecent(mailbox: MailboxId, through: Uid, signal?: Cancellable): Promise<Uid>
  close(): Promise<void>
}

/** Opens accounts and runs store maintenance. One per process; with `store-sqlite` it is a client of the store processes. */
export interface StoreService {
  /** `opts.perUser`: the account as a sharee sees its own per-user state (docs/reference/sharing.md §4). */
  open(account: AccountId, signal?: Cancellable, opts?: AccountOpenOptions): Promise<AccountStore>
  ensureAccount(account: AccountId, signal?: Cancellable): Promise<void>
  deleteAccount(account: AccountId, signal?: Cancellable): Promise<void>
  /** `haraka store verify`: blobs vs hashes, indexes vs blobs, UID/MODSEQ/quota/change-log invariants. */
  verify(account: AccountId | null, signal?: Cancellable): Promise<VerifyReport>
  /**
   * Removes blobs no mail or file row references and no append or upload still needs (mark and sweep, grace period).
   * `dryRun` counts the unreferenced blobs of any age and removes none.
   */
  gc(
    signal?: Cancellable,
    opts?: { readonly dryRun?: boolean },
  ): Promise<{ readonly removed: number; readonly bytes: number }>
  close(): Promise<void>
}

/** Store events as observe hooks (08 §3, 07 §4.1). They fire after commit, from whichever process committed. */
export interface AccountEvent {
  readonly account: AccountId
  readonly origin: ChangeOrigin
  readonly modseq: Modseq
}

export interface AccountCtx<C> extends BaseCtx<C> {
  /** The store event. */
  readonly event: AccountEvent
}

/** For the store's after-commit events in haraka-suite. */
export interface AccountContext extends ContextKind<AccountCtx<unknown>, AccountEvent> {}

/** Store events as observe hooks. They fire after commit, from whichever process committed. */
export interface StoreHooks {
  message_appended: ObserveSpec<AccountContext, [mailbox: MailboxInfo, uids: readonly Uid[]]>
  flags_changed: ObserveSpec<AccountContext, [mailbox: MailboxInfo, uids: UidSet, change: FlagChange]>
  /** Into or out of a `\Junk` mailbox is the spam-training signal (07 §5). */
  message_moved: ObserveSpec<AccountContext, [from: MailboxInfo, to: MailboxInfo, mapping: CopyResult['mapping']]>
  message_expunged: ObserveSpec<AccountContext, [mailbox: MailboxInfo, uids: UidSet]>
  mailbox_changed: ObserveSpec<
    AccountContext,
    [mailbox: MailboxInfo, change: 'created' | 'renamed' | 'deleted' | 'updated']
  >
}
