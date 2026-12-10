import type {
  Address,
  BounceCategory,
  DsnFields,
  EsmtpParams,
  JsonValue,
  QueueId,
  Reply,
  SessionId,
  TenantId,
  TraceId,
  TransactionId,
  AuthIdentity,
} from '@haraka/core'
import { BOUNCE_LANE } from './lanes.ts'
import type { TlsAttempt, TlsPolicy } from './tls-policy.ts'

/**
 * Ready queues are kept per (class, destination) (06 M13). `local` is delivery to the mail store (07 §4.1);
 * `dsn` and `report` keep bounces and DMARC/TLS-RPT reports from competing with user mail. Operators may add classes.
 */
export type TrafficClass = 'remote' | 'local' | 'dsn' | 'report' | (string & {})

export interface Destination {
  readonly class: TrafficClass
  /** Recipient domain for `remote`; account shard or store name for `local`. */
  readonly domain: string
  /** Outbound transport name (`smtp`, `lmtp`, `store`, an ESP plugin). */
  readonly transport: string
  /** Smarthost or LMTP target from routing; null = MX lookup. */
  readonly relay: { readonly host: string; readonly port: number } | null
  /**
   * The recipients' lane: its owner's `get_mx` resolves the hop on every attempt, and nothing else does (`outbound`:
   * routed as without a lane). Only the lane and its key are stored, never the hop, so a config change reaches queued
   * mail.
   */
  readonly lane?: string
  /** The lane owner's token (`Accept.key`), never a host or a credential: queue items are readable by the admin API. */
  readonly laneKey?: string
  /**
   * The item's tenant, campaign and egress pool, which the queue copies from the EnqueueRequest
   * (`queuedDestination`). Each tenant, campaign and pool of a domain is then a ready queue of its own: the scheduler
   * shares a busy domain out between them, and an operator suspends or rebinds one without touching the others.
   */
  readonly tenant?: TenantId
  readonly campaign?: string
  /** Egress pool (outbound traffic shaping) the item is bound to; unset, outbound's pool selection picks one. */
  readonly pool?: string
}

export type QueueRecipientStatus = 'pending' | 'delivered' | 'deferred' | 'bounced'

export interface QueueRecipient {
  readonly address: Address
  readonly params: EsmtpParams
  readonly status: QueueRecipientStatus
  readonly attempts: number
  readonly lastReply?: Reply
  /** Why the last attempt failed for this recipient, read from `lastReply` (`@haraka/outbound` bounce rule packs). */
  readonly category?: BounceCategory
  readonly dsn?: DsnFields
}

/** One queued message for one destination: v3's hmail/todo, with tenant and trace_id from day one (06 M14). */
export interface QueueItem {
  readonly id: QueueId
  readonly traceId: TraceId
  readonly tenant: TenantId | null
  readonly destination: Destination
  readonly mailFrom: Address
  readonly mailParams: EsmtpParams
  readonly rcpts: readonly QueueRecipient[]
  /** Transaction notes as JSON; after a restart it is plain data (01 §10 C3). */
  readonly notes: Readonly<Record<string, JsonValue>>
  readonly origin: {
    readonly session: SessionId | null
    readonly txn: TransactionId | null
    readonly remoteIp: string | null
    readonly auth: AuthIdentity | null
  }
  readonly size: number
  readonly queuedAt: number
  readonly nextAttemptAt: number
  readonly attempts: number
  /** Set from a v3 queue file's `force_tls`: delivery needs at least `required`. */
  readonly tlsPolicy: TlsPolicy | null
  readonly tlsAttempts: readonly TlsAttempt[]
  /** RFC 3461 envelope DSN parameters. */
  readonly dsn: { readonly ret?: 'FULL' | 'HDRS'; readonly envid?: string }
  /** Higher first within a ready queue (RFC 6710 MT-PRIORITY maps here). */
  readonly priority: number
  /** EnqueueRequest.holdUntil, kept so a client can tell a held send from one under way. */
  readonly holdUntil?: number
  /** Set by the quarantine path after N delivery-time crashes (00 §4.5). */
  readonly quarantined?: { readonly reason: string; readonly at: number }
}

/** What `queue_outbound` hands the queue. The queue assigns ids and splits per destination. */
export interface EnqueueRequest {
  readonly traceId: TraceId
  readonly tenant: TenantId | null
  readonly mailFrom: Address
  readonly mailParams: EsmtpParams
  readonly rcpts: readonly {
    readonly address: Address
    readonly params: EsmtpParams
    readonly destination: Destination
  }[]
  readonly notes: Readonly<Record<string, JsonValue>>
  readonly origin: QueueItem['origin']
  readonly dsn: QueueItem['dsn']
  readonly priority?: number
  /**
   * Epoch ms before which the item is not leased (JMAP delayed send, Undo Send); `remove(id)` before then cancels the
   * send. Absent: ready at once.
   */
  readonly holdUntil?: number
  /** A sending campaign (bulk injection): mail of one campaign is scheduled, suspended and reported together. */
  readonly campaign?: string
  /** Egress pool to send from, overriding outbound's pool selection. */
  readonly pool?: string
  readonly body: ReadableStream<Uint8Array>
}

/** The destination the items of `req` queue under: the routed one with the request's tenant, campaign and pool. */
export function queuedDestination(
  d: Destination,
  req: Pick<EnqueueRequest, 'tenant' | 'campaign' | 'pool'>,
): Destination {
  return {
    ...d,
    ...(req.tenant !== null && { tenant: req.tenant }),
    ...(req.campaign !== undefined && { campaign: req.campaign }),
    ...(req.pool !== undefined && { pool: req.pool }),
  }
}

/** `d` bound to egress pool `pool`; null unbinds it. */
export function withPool(d: Destination, pool: string | null): Destination {
  const { pool: _, ...rest } = d
  return pool === null ? rest : { ...rest, pool }
}

/** An administrative bounce reason ends up in DSNs and events: one line of printable text. */
const BOUNCE_REASON_MAX = 512

/** Throws a RangeError unless `reason` is one line of 1 to BOUNCE_REASON_MAX printable characters. */
export function checkBounceReason(reason: string): void {
  // a CR or LF would end the reply line in the DSN early and start one of the caller's; no control belongs in a reply
  const control = [...reason].some((c) => {
    const code = c.charCodeAt(0)
    return code < 0x20 || code === 0x7f
  })
  if (reason.trim() === '' || reason.length > BOUNCE_REASON_MAX || control)
    throw new RangeError(`a bounce reason is 1 to ${BOUNCE_REASON_MAX} printable characters on one line`)
}

/** `d` in the bounce lane: its next attempt fails every pending recipient with `reason` (`QueueStore.bounceMatching`). */
export function bounceDestination(d: Destination, reason: string): Destination {
  checkBounceReason(reason)
  return { ...d, lane: BOUNCE_LANE, laneKey: reason }
}

/**
 * An item's campaign and egress pool. Items that bulk-inject queued before these were destination fields keep them in
 * its notes; those items leave the queue within its lifetime (`[retry] max_age`).
 */
export function campaignOf(item: QueueItem): string | null {
  return item.destination.campaign ?? legacyBulkNote(item, 'campaign')
}

export function poolOf(item: QueueItem): string | null {
  return item.destination.pool ?? legacyBulkNote(item, 'pool')
}

function legacyBulkNote(item: QueueItem, key: 'campaign' | 'pool'): string | null {
  const note = item.notes.bulk_inject
  const value =
    note && typeof note === 'object' && !Array.isArray(note) ? (note as Record<string, JsonValue>)[key] : null
  return typeof value === 'string' ? value : null
}
