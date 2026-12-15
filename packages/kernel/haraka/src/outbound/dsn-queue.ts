import { isAscii } from 'node:buffer'
import diagnostics_channel from 'node:diagnostics_channel'
import type { Address, EnhancedStatus, JsonValue, Logger, Reply } from '#core'
import { createServiceRef } from '#core'
import { messageIdOf, senderVerified, type UnverifiedPolicy, unverifiedReason } from '#queue'
import type { EnqueueRequest, QueueItem, QueueRecipient, QueueStore } from '#queue'
import { recipientDsn } from '@haraka/smtp'
import { domainOf, envelopeAddress } from './address.ts'
import { permanentStatus } from './classify.ts'
import { buildDsn, type DsnAction, type DsnRecipient } from './dsn.ts'
import { readHeaderBlock } from './headers.ts'

/** A message this server generated (a DSN, a TLS report) as it is about to be queued. */
export interface GeneratedMessage {
  readonly mailFrom: Address
  readonly rcpts: readonly Address[]
  readonly notes: Readonly<Record<string, JsonValue>>
  readonly message: Uint8Array
}

/** Readies a generated message for the queue; may change its bytes and notes, never its envelope. */
export type PrepareGenerated = (mail: GeneratedMessage) => Promise<GeneratedMessage>

export interface DsnQueueOptions {
  readonly store: QueueStore
  readonly settings: () => {
    readonly me: string
    readonly dsnRet: 'FULL' | 'HDRS'
    readonly dsnMaxFullBytes: number
    readonly maxAgeMs: number
    readonly dsnUnverified?: UnverifiedPolicy
  }
  readonly log: Logger
  /** Runs `pre_send_trans_email` and DKIM-signs for `me` (so the report passes DMARC at the sender's provider). */
  readonly prepare?: PrepareGenerated
  /** True for a domain with mailboxes here: a DSN to it goes to the delivery step (class `local`), not to an MX. */
  readonly localDomain?: (domain: string) => Promise<boolean>
}

/** `node:diagnostics_channel` messages of DSN generation (core `DiagnosticChannels` style). */
export interface DsnChannels {
  /** A DSN was queued for `item`'s sender about `recipients`. */
  'haraka:dsn:queued': {
    readonly item: QueueItem
    readonly action: DsnAction
    readonly recipients: readonly string[]
    readonly messageId: string | null
    /** The DSN's own queue items. */
    readonly queued: readonly QueueItem[]
  }
}

const dsnChannel = diagnostics_channel.channel('haraka:dsn:queued')

/** One recipient a DSN reports on. */
export interface DsnSubject {
  readonly rcpt: QueueRecipient
  readonly reply: Reply
  readonly remoteMta?: string
  /**
   * The reply that refused or accepted the message (the peer's, the delivery step's or this server's), for
   * Diagnostic-Code.
   */
  readonly diagnostic?: Reply
}

/** RFC 3461 §4.1: no NOTIFY means FAILURE (and, at the MTA's choice, DELAY: Haraka sends delay notices). */
export function notifies(rcpt: QueueRecipient, kind: 'SUCCESS' | 'FAILURE' | 'DELAY'): boolean {
  const notify = recipientDsn(rcpt.params).notify
  if (!notify) return kind !== 'SUCCESS'
  return notify.includes(kind)
}

const bytesOf = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}

const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })

/**
 * Queues one RFC 3464 report of `action` for `subjects` to the item's envelope sender, with its RET and ENVID. A null
 * sender never gets one (RFC 5321 §6.1). The report has a null sender, so it cannot bounce in turn.
 *
 * Every DSN this server makes passes here, so the backscatter rule lives here too:
 * an unverified sender never gets a success report, gets failure and delay reports only with `[dsn] unverified =
 * send`, and then only the headers.
 */
export async function queueDsn(
  o: DsnQueueOptions,
  item: QueueItem,
  action: DsnAction,
  subjects: readonly DsnSubject[],
  now: number,
): Promise<void> {
  if (subjects.length === 0 || item.mailFrom.isNull()) return
  const s = o.settings()
  const verified = senderVerified(item)
  if (!verified && (s.dsnUnverified !== 'send' || action === 'delivered' || action === 'relayed')) {
    o.log
      .child({ queue_id: item.id, trace_id: item.traceId, origin: 'outbound' })
      .notice(
        `${action} DSN for ${subjects.map((e) => e.rcpt.address.address).join(', ')} to <${item.mailFrom.address}> not sent: ${unverifiedReason(item)}`,
      )
    return
  }
  const recipients: DsnRecipient[] = subjects.map((e) => {
    const orcpt = recipientDsn(e.rcpt.params).orcpt
    return {
      address: e.rcpt.address.address,
      ...(orcpt && { orcpt }),
      action,
      status:
        action === 'failed'
          ? permanentStatus(e.reply.enhanced, '5.0.0')
          : action === 'delayed'
            ? ((e.reply.enhanced ?? '4.0.0') as EnhancedStatus)
            : '2.0.0',
      ...(e.remoteMta && { remoteMta: e.remoteMta }),
      ...(e.diagnostic && { diagnostic: e.diagnostic }),
      lastAttemptAt: now,
      ...(action === 'delayed' && { willRetryUntil: item.queuedAt + s.maxAgeMs }),
    }
  })
  const full = verified && (item.dsn.ret ?? s.dsnRet) === 'FULL' && item.size <= s.dsnMaxFullBytes
  // a report of the headers alone never holds a large message in memory
  const original = full
    ? await bytesOf(await o.store.body(item.id))
    : Buffer.from(`${await readHeaderBlock(await o.store.body(item.id))}\r\n`, 'latin1')
  const bytes = buildDsn({
    reportingMta: s.me,
    to: item.mailFrom.address,
    ...(item.dsn.envid && { envid: item.dsn.envid }),
    arrivalAt: item.queuedAt,
    recipients,
    ret: full ? 'FULL' : 'HDRS',
    original,
    now,
    maxFullBytes: s.dsnMaxFullBytes,
  })
  const mail: GeneratedMessage = { mailFrom: envelopeAddress(''), rcpts: [item.mailFrom], notes: {}, message: bytes }
  const ready = o.prepare ? await o.prepare(mail) : mail
  const req: EnqueueRequest = {
    traceId: item.traceId,
    tenant: item.tenant,
    mailFrom: mail.mailFrom,
    // the returned message (or its raw UTF-8 headers) can be 8-bit; the text part never is
    mailParams: isAscii(ready.message) ? {} : { BODY: '8BITMIME' },
    rcpts: [
      {
        address: item.mailFrom,
        params: {},
        destination: (await o.localDomain?.(domainOf(item.mailFrom)))
          ? { class: 'local', domain: domainOf(item.mailFrom), transport: 'store', relay: null }
          : { class: 'dsn', domain: domainOf(item.mailFrom), transport: 'smtp', relay: null },
      },
    ],
    notes: ready.notes,
    origin: { session: null, txn: item.origin.txn, remoteIp: null, auth: null },
    dsn: {},
    priority: item.priority,
    body: streamOf(ready.message),
  }
  const queued = await o.store.enqueue(req)
  o.log
    .child({ queue_id: item.id, trace_id: item.traceId, origin: 'outbound' })
    .info(`${action} DSN for ${recipients.length} recipient(s) queued as ${queued.map((q) => q.id).join(',')}`)
  if (dsnChannel.hasSubscribers)
    dsnChannel.publish({
      item,
      action,
      recipients: recipients.map((r) => r.address),
      messageId: messageIdOf(
        Buffer.from(original.subarray(0, 64 * 1024))
          .toString('latin1')
          .split(/\r?\n\r?\n/, 1)[0] as string,
      ),
      queued,
    })
}

/**
 * DSNs for final outcomes reached outside the outbound runner, i.e. by the delivery step (`local` class). Provided by
 * the outbound service, so every report uses its settings, DKIM signing and routing.
 */
export interface DsnReporter {
  /**
   * Queues `failed` reports for bounced recipients that asked for FAILURE and `delivered` reports for delivered ones
   * that asked for SUCCESS. Call it before recording the outcomes: the queue removes the original once it is final.
   */
  final(item: QueueItem, rcpts: readonly QueueRecipient[]): Promise<void>
  /** `outbound.ini [dsn] unverified`, for the other automatic replies: vacation responses and relayed SRS bounces. */
  readonly unverified: UnverifiedPolicy
}

export const dsnReporterRef = createServiceRef<DsnReporter>('outbound.dsn')

export function dsnReporter(o: DsnQueueOptions & { readonly now?: () => number }): DsnReporter {
  const now = o.now ?? Date.now
  const subject = (r: QueueRecipient): DsnSubject => {
    // the delivery step records a reply on every final recipient
    const reply = r.lastReply as Reply
    return { rcpt: r, reply, diagnostic: reply }
  }
  return {
    get unverified() {
      return o.settings().dsnUnverified ?? 'drop'
    },
    async final(item, rcpts) {
      const at = now()
      const failed = rcpts.filter((r) => r.status === 'bounced' && notifies(r, 'FAILURE'))
      await queueDsn(o, item, 'failed', failed.map(subject), at)
      const delivered = rcpts.filter((r) => r.status === 'delivered' && notifies(r, 'SUCCESS'))
      await queueDsn(o, item, 'delivered', delivered.map(subject), at)
    },
  }
}
