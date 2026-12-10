import type { Address, Cancellable, Logger, Reply } from '@haraka/core'
import { createServiceRef } from '@haraka/core'
import type { QueueId } from '@haraka/core'
import type { QueueItem } from './item.ts'

/**
 * The seam between the SMTP session and a local delivery step (`@haraka/deliver` in haraka-suite). The session uses
 * these refs only when a service provides them; an MTA without one queues local mail as v3 did.
 */

/**
 * Where delivery reads a message's bytes: a stream, read once (a message small enough to stay in memory is; a larger
 * one is copied to the encrypted spool first), or `open()`, which hands out a fresh reader on every call (a queue
 * file, the SMTP session's body, a spool).
 */
export type MessageSource = ReadableStream<Uint8Array> | { readonly open: () => Promise<ReadableStream<Uint8Array>> }

/**
 * A message the SMTP session has received but not yet accepted: in memory (`chunks`), or too large for that and
 * re-opened for each pass of the check (`open`, with `size` for the quota).
 */
export type PendingMessage = {
  readonly mailFrom: Address
  /** The transaction notes, as the queue item will carry them (Sieve `spamtest` reads them). */
  readonly notes: Readonly<Record<string, unknown>>
} & (
  | { readonly chunks: readonly Uint8Array[] }
  | { readonly size: number; readonly open: () => Promise<ReadableStream<Uint8Array>> }
)

export interface RefusalRequest {
  readonly rcpt: Address
  /** A lazy loader lets the check skip reading the body unless an account has an active Sieve script. */
  readonly message: PendingMessage | (() => Promise<PendingMessage>) | null
  /** The message size, for the quota check beside a lazy loader. */
  readonly size?: number
  readonly log: Logger
  readonly signal?: Cancellable
}

export interface RecipientCheck {
  /**
   * The refusal delivery would certainly give `rcpt`, found before the SMTP session accepts it (a disabled mailbox, an
   * alias loop, the quota, the account's Sieve `reject`/`ereject`). Null when delivery may succeed.
   */
  refusal(req: RefusalRequest): Promise<Reply | null>
}

/** One recipient's end as the SMTP session reads it; the delivery step's own outcome carries more. */
export type LocalOutcome =
  | { readonly outcome: 'stored' | 'forwarded' | 'discarded' | 'deferred' }
  | { readonly outcome: 'rejected'; readonly reply: Reply }

export interface LocalDeliverer {
  deliver(item: QueueItem, body: MessageSource, signal?: Cancellable): Promise<ReadonlyMap<string, LocalOutcome>>
}

/**
 * Direct-local delivery (`deliver.ini [main] direct_local`): `enabled()` lets the SMTP session skip the queue for
 * local recipients and deliver straight through `deliver`, falling back to the queue on deferral or error.
 */
export interface DirectDeliverHandle {
  readonly deliver: LocalDeliverer
  readonly enabled: () => boolean
}

/** The delivery step's pre-acceptance check for the SMTP session. */
export const recipientCheckRef = createServiceRef<RecipientCheck>('deliver.check')
export const directDeliverRef = createServiceRef<DirectDeliverHandle>('deliver.direct')

/** One recipient of `LocalRecipientsEnded`. */
export interface LocalRecipientEnd {
  readonly address: string
  readonly reply: Reply
  /** The account and mailbox a `delivered` copy was stored in; null when it was forwarded or discarded, or failed. */
  readonly account: string | null
  readonly mailbox: string | null
}

/** The recipients of one local delivery that ended in one outcome, published once that outcome is final (event export). */
export interface LocalRecipientsEnded {
  readonly type: 'delivered' | 'bounced' | 'deferred' | 'expired'
  readonly item: QueueItem
  readonly attempt: number
  /** The message's `Message-ID`, read only while someone subscribes. */
  readonly messageId: string | null
  readonly recipients: readonly LocalRecipientEnd[]
  /** `deferred` in the queue: when the next attempt is due. Absent where the sending MTA retries (LMTP-in). */
  readonly nextAttemptAt?: number
}

/** The diagnostics channels of a local delivery (`@haraka/deliver` publishes them). */
export interface LocalDeliveryChannels {
  'haraka:delivery:start': {
    readonly queue: QueueId
    readonly traceId: QueueItem['traceId']
    /** The transaction the message came from; the trace continues it. */
    readonly txn: QueueItem['origin']['txn']
  }
  'haraka:delivery:end': {
    readonly queue: QueueId
    readonly traceId: QueueItem['traceId']
    readonly outcomes: ReadonlyMap<string, LocalOutcome>
    /** This delivery's own time. */
    readonly durationMs: number
    /** The item's age at the end of the delivery. */
    readonly queuedMs: number
  }
  'haraka:delivery:local': LocalRecipientsEnded
}
