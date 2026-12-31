import type {
  AccountId,
  Address,
  BaseCtx,
  Cancellable,
  ContextKind,
  DecideSpec,
  DsnFields,
  Logger,
  ObserveSpec,
  PrincipalId,
  ProvideSpec,
  QueueId,
  Reply,
  TransformSpec,
  Uid,
} from 'haraka/core'
import { createServiceRef } from 'haraka/core'
import type { AddressResolution, Principal } from '#auth'
import type { MessageIndex } from '@haraka/message-index'
import type { MessageSource, QueueItem, RefusalRequest } from 'haraka/queue'
import type { Flag, MailboxInfo } from '#store'

/**
 * The local delivery step (07 §4.2), run per recipient for queue items of class `local`:
 * resolve → per-recipient fork → sieve → classify → [encrypt at rest] → store.append | forward | reject as DSN.
 * It is the `store` outbound transport, so retries, deferral and DSNs reuse the queue.
 */
export type DeliveryStepName = 'resolve' | 'sieve' | 'classify' | 'encrypt' | 'store' | 'forward'

export interface LocalRecipient {
  readonly address: Address
  readonly resolution: AddressResolution
  /** Set once resolution reached an individual or shared mailbox. */
  readonly principal: Principal | null
  readonly account: AccountId | null
  /** Plus-address detail (`user+detail@`), for Sieve `:detail` and auto-filing. */
  readonly detail: string | null
}

/** RFC 5228 actions and the extensions a v4 Sieve engine runs; the interpreter itself is the `sieve` package. */
export type SieveAction =
  | { readonly action: 'keep'; readonly flags?: readonly Flag[] }
  | {
      readonly action: 'fileinto'
      readonly mailbox: string
      readonly flags?: readonly Flag[]
      readonly create: boolean
      readonly specialUse?: string
    }
  | {
      readonly action: 'redirect'
      readonly address: string
      readonly copy: boolean
      readonly notify?: string
      readonly ret?: 'FULL' | 'HDRS'
    }
  | { readonly action: 'discard' }
  | { readonly action: 'reject' | 'ereject'; readonly reason: string }
  /** RFC 5293 editheader: this account's stored copies and redirects carry this message instead of the original. */
  | { readonly action: 'edit'; readonly size: number; readonly open: () => Promise<ReadableStream<Uint8Array>> }

export interface SieveRunner {
  /** The account's active script, or null. */
  script(account: AccountId, signal?: Cancellable): Promise<{ readonly id: string; readonly source: string } | null>
  run(
    script: { readonly id: string; readonly source: string },
    input: SieveInput,
    signal?: Cancellable,
  ): Promise<readonly SieveAction[]>
  /**
   * The script's `reject` or `ereject` for this message, found without side effects (no responses sent, nothing
   * tracked), so the SMTP session can refuse before it accepts (RFC 5429 §2.1.1). Null: the script does not refuse.
   */
  refusal?(
    script: { readonly id: string; readonly source: string },
    input: SieveInput,
    signal?: Cancellable,
  ): Promise<{ readonly action: 'reject' | 'ereject'; readonly reason: string } | null>
  /** Releases cached per-account watchers and store handles. */
  close?(): Promise<void>
}

export interface SieveInput {
  /** The account whose script runs. */
  readonly account: AccountId
  /** Its owner: the actor of `fileinto` and `mailboxexists` on other accounts' mailboxes. */
  readonly principal?: PrincipalId
  /** Bound to this copy's queue, transaction and account ids. */
  readonly log: Logger
  readonly envelope: { readonly from: Address; readonly to: Address }
  /**
   * RFC 5233 for Sieve `:user` and `:detail`: the recipient's detail as address resolution found it (null: none) and
   * its domain's separators. Absent: every address splits at `+`.
   */
  readonly subaddress?: { readonly detail: string | null; readonly separators: string }
  readonly index: MessageIndex
  /** A fresh reader of the whole message; a large one is read from its source, so this may take a moment. */
  readonly body: (signal?: Cancellable) => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>
  readonly findings: Readonly<Record<string, unknown>>
  /** False: automatic replies to the envelope sender are off (unverified sender); vacation sends nothing. */
  readonly autoReply?: boolean
}

/** Findings → Inbox | Junk | quarantine | reject (07 §4.1): the delivery-time policy. */
export type Classification =
  | { readonly verdict: 'inbox' }
  | { readonly verdict: 'junk'; readonly reason: string }
  | { readonly verdict: 'quarantine'; readonly reason: string }
  | { readonly verdict: 'reject'; readonly reply: Reply; readonly dsn: DsnFields }

export type RecipientOutcome =
  | { readonly outcome: 'stored'; readonly account: AccountId; readonly mailbox: MailboxInfo; readonly uid: Uid }
  | { readonly outcome: 'forwarded'; readonly queueIds: readonly QueueId[] }
  | { readonly outcome: 'rejected'; readonly reply: Reply; readonly dsn: DsnFields }
  | { readonly outcome: 'deferred'; readonly reply: Reply }
  | { readonly outcome: 'discarded'; readonly reason: string }

/** One message on its way into one local mailbox. */
export interface LocalDelivery {
  /** The queue item being delivered. */
  readonly item: QueueItem
  /** The local recipient this delivery is for. */
  readonly rcpt: LocalRecipient
  /** The MIME index of the message. */
  readonly index: MessageIndex
}

export interface LocalDeliveryCtx<C> extends BaseCtx<C> {
  /** The local delivery. */
  readonly delivery: LocalDelivery
}

/** Level A: hand off to an external store over LMTP (Dovecot, Cyrus, Stalwart, WildDuck) instead of `store.append`. */
export interface LmtpStoreTarget {
  readonly host: string
  readonly port: number
  readonly tls: boolean
  /** Send MAIL and every RCPT in one batch (RFC 2920) instead of waiting for each reply. */
  readonly pipelining: boolean
}

export interface DeliverService {
  /**
   * Delivers `item`'s message. Up to `max_in_memory` bytes it is held in memory and stored through `appendRaw`; a
   * larger one is re-read from `body` for each pass that needs it (the index, Sieve, the blob write, redirects).
   */
  deliver(item: QueueItem, body: MessageSource, signal?: Cancellable): Promise<ReadonlyMap<string, RecipientOutcome>>
  /**
   * The refusal delivery would certainly give `rcpt`, found before the SMTP session accepts it: a disabled mailbox
   * or an alias loop, a full mailbox, and with the message also its size against the quota and the account's Sieve
   * `reject`/`ereject`. Null when delivery may succeed; unknown addresses are the RCPT check's business.
   *
   * `message` may be a lazy loader so callers avoid materialising the body and notes unless an account actually has
   * an active Sieve script; pass `size` alongside a lazy loader for the quota check.
   */
  refusal?(req: RefusalRequest): Promise<Reply | null>
  /** Releases cached per-account watchers and store handles. */
  close?(): Promise<void>
}

/** One message for a mailing list: a post, a command (`detail` `subscribe`, `unsubscribe`, …) or a member's bounce. */
export interface ListDelivery {
  readonly item: QueueItem
  /** As addressed, subaddress included. */
  readonly address: Address
  readonly list: Principal
  /** The subaddress; null for a post. */
  readonly detail: string | null
  /** The primary addresses of the list's directory members. */
  readonly members: readonly string[]
  readonly size: number
  /** Bound to the item's queue and transaction ids. */
  readonly log: Logger
  /** A fresh reader of the whole message. */
  body(): ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>
}

/**
 * Mailing lists (the `lists` service): a list principal it knows takes its mail whole instead of expanding to its
 * members, so the list can rewrite, moderate and re-send it.
 */
export interface MailingLists {
  has(list: PrincipalId, signal?: Cancellable): Promise<boolean>
  receive(delivery: ListDelivery, signal?: Cancellable): Promise<RecipientOutcome>
}

export const mailingListsRef = createServiceRef<MailingLists>('deliver.lists')

/**
 * Mail that is not for a person's inbox: the DMARC aggregate reports sent to a domain's `rua` addresses. Delivery asks
 * before it runs the account's Sieve script.
 */
export interface ReportIntake {
  /**
   * Whether mail of `size` bytes to one of `addresses` (the envelope recipient and where it resolved to) may be a
   * report: the intake is on, the address is in the `rua` of a domain that has reports on, the message is not too large.
   * `mailbox` is where delivery files a report, marked read.
   */
  wants(
    request: { readonly addresses: readonly string[]; readonly size: number },
    signal?: Cancellable,
  ): Promise<ReportTarget | null>
  /**
   * Reads the message and keeps its data when it is a report. False: it is not one, or reading it failed, and
   * delivery goes on as usual.
   */
  receive(target: ReportTarget, read: () => Promise<Uint8Array>, signal?: Cancellable): Promise<boolean>
}

export interface ReportTarget {
  readonly domain: string
  readonly mailbox: string
}

export const reportIntakeRef = createServiceRef<ReportIntake>('deliver.report-intake')

/** For the steps that deliver a message into a local mailbox, in haraka-suite. */
export interface LocalDeliveryContext extends ContextKind<LocalDeliveryCtx<unknown>, LocalDelivery> {}

export interface DeliverHooks {
  /** Directory first, then plugins (catch-all rules, external alias maps). */
  deliver_resolve: ProvideSpec<LocalDeliveryContext, [address: Address], AddressResolution, 'reject' | 'tempfail'>
  /** After the account's Sieve script ran; plugins may add or remove actions. */
  deliver_sieve: TransformSpec<LocalDeliveryContext, readonly SieveAction[]>
  /** Spam, AV and auth findings → where the copy goes. `quarantine` with a mailbox files it there (Junk). */
  deliver_classify: DecideSpec<LocalDeliveryContext, [], 'accept' | 'quarantine' | 'reject' | 'tempfail' | 'discard'>
  /** Optional encryption at rest (07 §4.4): transforms the bytes before the blob write. */
  deliver_encrypt: TransformSpec<LocalDeliveryContext, ReadableStream<Uint8Array>, [principal: PrincipalId]>
  delivered_local: ObserveSpec<LocalDeliveryContext, [outcome: RecipientOutcome]>
}

export { toAddress, splitDetail } from './address.ts'
export { junkReason } from './classify.ts'
export { junkClassify } from './junk-classify.ts'
export { deliverHookTable, localDeliveryContext } from './hooks.ts'
export {
  createDeliverService,
  type DeliverServiceOptions,
  type ForwardRequest,
} from './service.ts'
export {
  LOCAL_RETRY_SCHEDULE,
  type LocalDeliveryHandle,
  type LocalDeliveryOptions,
  startLocalDelivery,
} from './worker.ts'
export type { ListRecipient } from './resolve.ts'
export { createLmtpHandler, type LmtpHandlerOptions } from './lmtp.ts'
export { type PostTarget, type SharedFolders, sharedFolders } from './shared.ts'
export { createLmtpStoreTransport, type LmtpStoreTransportOptions } from './lmtp-out.ts'
