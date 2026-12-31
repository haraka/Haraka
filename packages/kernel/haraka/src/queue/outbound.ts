import type {
  BaseCtx,
  Cancellable,
  ContextKind,
  DecideSpec,
  LifecycleSpec,
  Logger,
  ObserveSpec,
  ProvideSpec,
  RemoteInfo,
  Reply,
  Session,
  Transaction,
  TransactionCtx,
  TransformSpec,
} from '#core'
import type { Destination, QueueItem, QueueRecipient } from './item.ts'
import type { TlsAttempt, TlsPolicy } from './tls-policy.ts'

/** v3 HarakaMx (get_mx OK may return a host string, object or array: the legacy stage normalises to this). */
export interface MxHost {
  readonly exchange: string
  readonly priority: number
  readonly port: number
  /** Deliver with LMTP instead of SMTP. */
  readonly lmtp: boolean
  readonly auth?: { readonly user: string; readonly pass: string; readonly mechanism?: string }
  readonly bindIp?: string
  readonly fromDns: boolean
  /** Replaces outbound.ini `[tls] mode` for this MX (v3 `mx.tls`); host lists, MTA-STS, DANE and REQUIRETLS still apply. */
  readonly tls?: 'none' | 'opportunistic' | 'required' | 'verify'
}

/**
 * One attempt to deliver one queue item.
 * @v3 hmail
 */
export interface DeliveryAttempt {
  /**
   * The queue item: its recipients, sender, notes and destination.
   * @v3 hmail.todo
   */
  readonly item: QueueItem
  /**
   * The attempt number.
   * @v3 hmail.num_failures
   */
  readonly attempt: number
  /** Epoch milliseconds when the attempt began. */
  readonly startedAt: number
}

/** The positional v3 `delivered` params as a record: `[host, ip, response, delay, port, mode, ok_recips, secured, authenticated]`. */
export interface DeliveryReport {
  readonly host: string
  readonly ip: string
  readonly response: Reply
  readonly delayMs: number
  readonly port: number
  readonly mode: 'SMTP' | 'LMTP' | (string & {})
  readonly delivered: readonly QueueRecipient[]
  readonly secured: boolean
  readonly authenticated: boolean
  readonly tls: TlsAttempt | null
}

export interface DeferInfo {
  readonly delayMs: number
  readonly error: string
  readonly rcpts: readonly QueueRecipient[]
}

/** `send_email` returned DELAY (a `tempfail` with `retryAfter`): nothing was sent and no recipient was consumed. */
export interface DelayInfo {
  readonly retryAfterMs: number
  readonly rcpts: readonly QueueRecipient[]
}

/**
 * How one delivery attempt ends. Contract, checked by the queue conformance tests:
 * 1. Every attempt of a queue item ends in terminal events that cover each of its recipients exactly once:
 *    `delivered`, `bounce` or `deferred`, one event per group of recipients with the same outcome. A partial delivery
 *    therefore reports each recipient once, in the group it ended in.
 * 2. A `send_email` DELAY ends the attempt with exactly one `delayed` event covering every recipient.
 * 3. No attempt ends without its events: a crash, timeout or lost lease ends it as `deferred`, fired once before the
 *    item is leased again (after a restart, by the process that takes the expired lease).
 * 4. No event fires twice for the same attempt and recipient, so counters that a plugin raises when an attempt starts
 *    (limit's outbound concurrency, postshiba-08) can be lowered on these events and never leak.
 */
export type AttemptEnd =
  | { readonly event: 'delivered'; readonly attempt: number; readonly report: DeliveryReport }
  | {
      readonly event: 'bounce'
      readonly attempt: number
      readonly error: Reply
      readonly rcpts: readonly QueueRecipient[]
    }
  | { readonly event: 'deferred'; readonly attempt: number; readonly info: DeferInfo }
  | { readonly event: 'delayed'; readonly attempt: number; readonly info: DelayInfo }

export interface DeliveryCtx<C> extends BaseCtx<C> {
  /**
   * The delivery attempt.
   * @v3 hmail
   */
  readonly delivery: DeliveryAttempt
  /** Bound to queue_id and the original txn_id + trace_id (00 §3.2.14.4). */
  readonly log: Logger
}

export type RecipientOutcome = {
  readonly rcpt: QueueRecipient
  readonly outcome: 'delivered' | 'deferred' | 'bounced'
  readonly reply: Reply
}

/** Delivers one leased item to one destination. SMTP is the default transport; LMTP, the store and ESP APIs are others. */
export interface OutboundTransport {
  readonly name: string
  deliver(
    item: QueueItem,
    mx: readonly MxHost[],
    tls: TlsPolicy | null,
    body: ReadableStream<Uint8Array>,
    log: Logger,
    signal?: Cancellable,
  ): Promise<{
    readonly results: readonly RecipientOutcome[]
    readonly report: DeliveryReport | null
  }>
}

export interface OutboundOptions {
  readonly maxConnectionsPerDestination: number
  readonly maxConnections: number
  /** RSET reuse: messages per connection, idle time before close. */
  readonly reuse: { readonly maxMessages: number; readonly idleMs: number }
  readonly pipelining: boolean
  /** Retry schedule in seconds; past its end the message bounces. */
  readonly retrySchedule: readonly number[]
  /** Delivery-time crashes before the item is quarantined instead of retried (00 §4.5). */
  readonly quarantineAfterCrashes: number
}

/**
 * `pre_send_trans_email`'s context: a relayed SMTP transaction, or a message this server generated (a DSN, a TLS
 * report, a v3 plugin's `outbound.send_email`), which has no session.
 */
export interface SendTransCtx<C> extends Omit<TransactionCtx<C>, 'session' | 'remote'> {
  readonly session: Session | null
  readonly remote: RemoteInfo | undefined
}

export interface SendTransContext extends ContextKind<SendTransCtx<unknown>, Transaction> {}

/** The context of outbound hooks: one delivery attempt of one queue item. */
export interface DeliveryContext extends ContextKind<DeliveryCtx<unknown>, DeliveryAttempt> {}

/**
 * The v3 outbound hooks plus native additions marked NEW. `deferred`, `bounce`, `delivered` and `delayed` are the
 * terminal events of an attempt (AttemptEnd).
 */
export interface OutboundHooks {
  /** v3: runs on the transaction before `outbound.send_trans_email` splits it; may still edit it. */
  pre_send_trans_email: LifecycleSpec<SendTransContext, [txn: Transaction]>
  /** v3: `tempfail` with `retryAfter` = v3 DELAY (ends the attempt as `delayed`); `accept` = the plugin took the message. */
  send_email: DecideSpec<DeliveryContext, [], 'accept' | 'tempfail'>
  /**
   * v3 (haraka/Haraka#3716): where this attempt goes, before MX lookup (smarthost, LMTP, local class); a `relay` skips
   * `get_mx` and DNS. `reject` bounces the attempt's recipients, `tempfail` defers them.
   */
  route: TransformSpec<DeliveryContext, Destination, [], 'reject' | 'tempfail'>
  get_mx: ProvideSpec<DeliveryContext, [domain: string], readonly MxHost[], 'tempfail' | 'reject'>
  /** NEW: computes the per-message TLS policy for this attempt. */
  tls_policy: TransformSpec<DeliveryContext, TlsPolicy>
  /**
   * NEW: names the egress pool of this attempt (traffic shaping on). The value passed in is the default choice: the
   * item's bound pool, else outbound's `pool_selection` by tenant, campaign, sender and recipient domain. A pool the
   * shaping rules do not define keeps the default.
   */
  select_egress: TransformSpec<DeliveryContext, string>
  /**
   * v3 deleted the mail on anything but CONT/DENYSOFT (01 §10 C2). Native: `discard` must be explicit; `tempfail` with
   * `retryAfter` replaces the retry delay (v3 DENYSOFT <seconds>); any other return keeps the deferral.
   */
  deferred: DecideSpec<DeliveryContext, [info: DeferInfo], 'discard' | 'tempfail'>
  /** Runs before the DSN is queued; `discard` sends none (v3: any verdict but CONT). */
  bounce: DecideSpec<DeliveryContext, [error: Reply, rcpts: readonly QueueRecipient[]], 'discard'>
  delivered: ObserveSpec<DeliveryContext, [report: DeliveryReport]>
  /** NEW: the attempt ended in a `send_email` DELAY. */
  delayed: ObserveSpec<DeliveryContext, [info: DelayInfo]>
}
