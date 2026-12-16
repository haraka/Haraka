import type { AccountId, BlobId, Cancellable, MailboxId, MessageId, Uid, UidValidity } from 'haraka/core'
import type { CollectionKind, GroupwareOrigin, SyncToken } from '#groupware'
import type { AccountStore, ChangeOrigin } from './account-store.ts'
import type { Flag, MessageMeta, SpecialUse } from './model.ts'
import { pages, uidSet } from './uidset.ts'

/** A message leaving a held account: what the hold keeps, and its bytes. */
export interface HeldMessage {
  readonly mailbox: { readonly id: MailboxId; readonly name: string; readonly specialUse: readonly SpecialUse[] }
  readonly uidValidity: UidValidity
  readonly uid: Uid
  readonly emailId: MessageId
  readonly blob: BlobId
  readonly size: number
  readonly internalDate: number
  readonly flags: readonly Flag[]
  open(signal?: Cancellable): Promise<ReadableStream<Uint8Array>>
}

/** A calendar or contact object leaving a held account, or the version a write replaces. */
export interface HeldObject {
  readonly kind: CollectionKind
  readonly collection: string
  readonly name: string
  readonly contentType: string
  readonly data: Uint8Array
  /** The change that wrote this version: with `collection` and `name` it names the version. */
  readonly modseq: SyncToken
}

/** The write that removed or replaced a kept version, once it committed. */
export interface HeldRemoval extends Omit<HeldObject, 'data'> {
  /** Who removed or replaced it. */
  readonly origin: GroupwareOrigin
}

/**
 * A legal hold, asked at the store's one removal choke point (`createStoreService` and `createGroupwareService`):
 * EXPUNGE, REPLACE and mailbox delete from every protocol, groupware deletes and overwrites, sharee and the retention
 * job go through it. The user still sees the removal; the hold keeps a hidden copy first, and a removal whose copy
 * fails fails too. Deleting a held account is refused.
 */
export interface LegalHold {
  /** Asked before every removal: answer from memory. */
  held(account: AccountId, signal?: Cancellable): Promise<boolean>
  keepMessages(account: AccountId, messages: readonly HeldMessage[], signal?: Cancellable): Promise<void>
  /**
   * A write keeps the version it replaces before it commits, and one that lost a race to another write keeps it again
   * and retries: keep one copy per version (`collection`, `name`, `modseq`).
   */
  keepObjects(account: AccountId, objects: readonly HeldObject[], signal?: Cancellable): Promise<void>
  /**
   * After the write that removed or replaced kept versions committed, and only by that write: who did it and when. A
   * write that lost the race never names itself, so the record names the actual actor.
   */
  recordRemovals(account: AccountId, removals: readonly HeldRemoval[], signal?: Cancellable): Promise<void>
}

/** The fields `purgeOlder` reads and hands to `beforeExpunge`. */
export const PURGE_FIELDS = ['flags', 'internalDate', 'saveDate', 'size', 'blob', 'ids'] as const

export interface PurgeOptions {
  readonly origin: ChangeOrigin
  /** Messages per commit. */
  readonly pageSize: number
  /** Counts what would go and changes nothing. */
  readonly dryRun?: boolean
  /** Sees each page before it is expunged (archiving); a throw stops the purge with that page kept. */
  readonly beforeExpunge?: (page: readonly MessageMeta[]) => Promise<void>
}

/**
 * Retention: expunges the messages of `mailbox` saved before `before` (ms), a page per commit. Age is SAVEDATE (RFC
 * 8514) when the driver keeps it, so a year-old message moved to Trash today gets the Trash period from today;
 * INTERNALDATE otherwise. Each page is flagged `\Deleted` and expunged by UID, so the user's own `\Deleted` messages
 * outside the page stay.
 */
export async function purgeOlder(
  store: AccountStore,
  mailbox: MailboxId,
  before: number,
  opts: PurgeOptions,
  signal?: Cancellable,
): Promise<{ readonly messages: number; readonly bytes: number }> {
  const old: MessageMeta[] = []
  for await (const page of store.fetchMeta(mailbox, { ranges: [[1, 0xffff_ffff]] }, PURGE_FIELDS, {}, signal))
    for (const m of page) if ((m.saveDate ?? (m.internalDate as number)) < before) old.push(m)
  let bytes = 0
  for (const m of old) bytes += m.size as number
  if (opts.dryRun) return { messages: old.length, bytes }
  for (const page of pages(old, opts.pageSize)) {
    await opts.beforeExpunge?.(page)
    const uids = uidSet(page.map((m) => m.uid))
    await store.store(mailbox, uids, { op: 'add', flags: ['\\Deleted'] }, null, opts.origin, signal)
    await store.expunge(mailbox, uids, opts.origin, signal)
  }
  return { messages: old.length, bytes }
}
