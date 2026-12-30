import type {
  Address,
  AuthIdentity,
  Cancellable,
  DecideSpec,
  EsmtpParams,
  HeaderView,
  LifecycleSpec,
  MessageBody,
  ObserveSpec,
  ProvideSpec,
  Recipient,
  RecordedDecision,
  Refuse,
  RemoteInfo,
  SessionContext,
  TlsInfo,
  TransactionContext,
  TransformSpec,
  Verdict,
} from '#core'
import type { MimeTree } from '@haraka/message-index'

/** The MTA's message body with lazy MIME (00 §3.2.3); `haraka` passes it as the SMTP transaction's body type. */
export interface MimeBody extends MessageBody {
  /** Parses MIME on first call; later calls return the same tree. */
  mime(signal?: Cancellable): Promise<MimeTree>
}

/** What a check can declare in `needs` once MIME is available. */
export interface MimeNeeds {
  mime: MimeTree
}

/** Returned by the `queue` and `queue_outbound` providers; the queue_ok argument. */
export interface QueueReceipt {
  /** e.g. the downstream server's queue id, or the v4 queue id. */
  readonly id: string
  /** The 250 text after DATA, `Message Queued` when unset; the session appends ` (<transaction id>)`. */
  readonly text?: string
}

/**
 * The 250 text after DATA, also queue_ok's `reply` (v3's params; connection.js queue_respond): the receipt's text, else
 * `Message Queued`, then the transaction id. The only place the id is added: receipt texts never carry it.
 */
export const queueReply = (receipt: QueueReceipt | undefined, txn: string): string =>
  `${receipt?.text ?? 'Message Queued'} (${txn})`

/**
 * One part `body_filter` gets: a text/* or message/* part that is not an attachment, as v3 filtered (haraka-email-message
 * Body). A message/rfc822 part comes whole; the parts inside it are not visited.
 */
export interface BodyPartInfo {
  /** Lower-cased `type/subtype`. */
  readonly contentType: string
  /** The `charset` parameter as sent; null when absent. */
  readonly charset: string | null
  /** Lower-cased; `7bit` when absent. */
  readonly transferEncoding: string
  /** The lower-cased Content-Disposition type (`inline`); null when absent. */
  readonly disposition: string | null
  /** MIME part path, `1.2`; empty string for a single-part message. */
  readonly part: string
}

/**
 * The SMTP/LMTP session hooks: each v3 session hook with its v3 meaning (01 §12.3), plus native additions marked NEW.
 * `B` is the message body type the transaction carries (`haraka` passes the body with `mime()`).
 */
export interface SmtpHooks<B extends MessageBody = MessageBody> {
  /** Every handler runs; verdicts are ignored (v3). */
  connect_init: LifecycleSpec<SessionContext>
  /** Provides the verified PTR name, or null. */
  lookup_rdns: ProvideSpec<SessionContext, [], string | null, Refuse>
  connect: DecideSpec<SessionContext, [], Verdict>
  /** EHLO keywords, e.g. `['PIPELINING', 'SIZE 26214400']`. */
  capabilities: TransformSpec<SessionContext, readonly string[]>
  /** `reply` = the plugin answered; v3 HOOK_NEXT exists only in the legacy stage. */
  unrecognized_command: DecideSpec<SessionContext, [verb: string, rest: string], Refuse | 'reply'>
  helo: DecideSpec<SessionContext, [host: string], Verdict>
  ehlo: DecideSpec<SessionContext, [host: string], Verdict>
  /** NEW. After a SASL exchange succeeded; may still refuse the identity (policy, bans, tenant state). */
  auth: DecideSpec<SessionContext, [identity: AuthIdentity], Verdict>
  /** The transaction exists before this hook runs (01 §10 C3). */
  mail: DecideSpec<TransactionContext<B>, [from: Address, params: EsmtpParams], Verdict>
  /** CONT with no relaying and no accept = 550 "I cannot deliver mail for …" (v3 default kept). */
  rcpt: DecideSpec<TransactionContext<B>, [rcpt: Recipient], Verdict>
  rcpt_ok: DecideSpec<TransactionContext<B>, [rcpt: Recipient], Verdict>
  data: DecideSpec<TransactionContext<B>, [], Verdict>
  /**
   * NEW (v3 `add_body_filter`). Rewrites one decoded body part (text/* or message/*, not an attachment; transfer
   * encoding removed, still in its charset) once DATA is in, before `data_post`, and on a JMAP EmailSubmission
   * before it is queued (an authenticated session on listener `jmap`): return the new bytes, or nothing to keep them.
   * A changed part is re-encoded in its own transfer encoding; the message is rewritten only when a part changed.
   */
  body_filter: TransformSpec<TransactionContext<B>, Uint8Array, [part: BodyPartInfo]>
  data_post: DecideSpec<TransactionContext<B>, [], Verdict | 'discard' | 'quarantine'>
  max_data_exceeded: DecideSpec<TransactionContext<B>, [], 'reject' | 'disconnect'>
  /** First provider takes the message (v3 OK). Nothing provided = 451 "Queuing declined or disabled, try later". */
  queue: ProvideSpec<TransactionContext<B>, [], QueueReceipt, Refuse | 'discard' | 'quarantine'>
  /** As `queue`, for relaying transactions; default provider is the v4 outbound queue. */
  queue_outbound: ProvideSpec<TransactionContext<B>, [], QueueReceipt, Refuse | 'discard' | 'quarantine'>
  queue_ok: ObserveSpec<TransactionContext<B>, [receipt: QueueReceipt, reply: string]>
  /** The argument native handlers get; the legacy stage passes none (v3 `vrfy` gets no params, 01 §10 C2). */
  vrfy: DecideSpec<SessionContext, [argument: string], Verdict>
  noop: DecideSpec<SessionContext, [], Refuse>
  rset: LifecycleSpec<SessionContext>
  quit: LifecycleSpec<SessionContext>
  /** Runs while the transaction is still bound, also when the connection ends with one open, before `disconnect` (v3). */
  reset_transaction: LifecycleSpec<SessionContext>
  disconnect: ObserveSpec<SessionContext>
  /** Runs on every reject/tempfail before it is sent. `accept` overrides it and resumes the original chain (v3 OK). */
  deny: DecideSpec<SessionContext, [denied: RecordedDecision], 'accept'>
}

/** What an SMTP-phase check can declare in `needs`; core skips, delays or reorders checks on it. */
export interface SmtpNeeds<B extends MessageBody = MessageBody> {
  'remote.ip': RemoteInfo['ip']
  'remote.host': RemoteInfo['host']
  helo: string
  tls: TlsInfo | null
  auth: AuthIdentity | null
  'envelope.mailFrom': Address
  'envelope.rcpts': readonly Recipient[]
  headers: HeaderView
  body: B
}
