import { hash } from 'node:crypto'
import type { DeliveryEvent, DeliveryEventType, Reply } from '@haraka/core'
import type { DsnChannels, OutboundChannels, RecipientsEnded } from '@haraka/outbound'
import { campaignOf, type LocalRecipientsEnded, poolOf, type QueueChannels, type QueueItem } from '@haraka/queue'
import type { FblChannels } from '@haraka/suppression'

/**
 * The event id: a hash of what makes the event this event (type, queue id, attempt, recipient, and a DSN's action), so
 * a repeat of it (a batch sent again after a crash, or an outcome published again after a re-attempt) has the same id
 * and a consumer can drop it.
 */
export function eventId(
  type: DeliveryEventType,
  queueId: string,
  attempt: number,
  recipient: string,
  extra = '',
): string {
  return hash('sha256', `${type}\n${queueId}\n${attempt}\n${recipient}\n${extra}`, 'hex').slice(0, 32)
}

const iso = (ms: number) => new Date(ms).toISOString()

/** Reply text kept per event: a remote server's reply is unbounded, an event line is not. */
const REPLY_TEXT_MAX = 4096

const replyOf = (r: Reply): DeliveryEvent['reply'] => ({
  code: r.code,
  enhanced: r.enhanced ?? null,
  text: r.lines.join(' ').slice(0, REPLY_TEXT_MAX),
})

/**
 * The fields every event starts with, in this order. `queuedEvents` and `endedEvents` (an event per recipient of every
 * message) write them into one literal instead: a spread copy per event costs measurably at bulk rates.
 */
function base(item: QueueItem, messageId: string | null, now: number) {
  return {
    v: 1 as const,
    time: iso(now),
    queueId: item.id,
    messageId,
    traceId: item.traceId,
    tenant: item.tenant,
    sender: item.mailFrom.address,
    lane: item.destination.lane ?? null,
    campaign: campaignOf(item),
    pool: poolOf(item),
  }
}

const destination = (item: QueueItem, mx: string | null, ip: string | null, site: string | null) => ({
  domain: item.destination.domain,
  class: item.destination.class,
  mx,
  ip,
  site,
})

/** `haraka:queue:queued` as events, one per recipient. */
export function queuedEvents(m: QueueChannels['haraka:queue:queued'], now: number): DeliveryEvent[] {
  const time = iso(now)
  const out: DeliveryEvent[] = []
  for (const item of m.items) {
    const campaign = campaignOf(item)
    const pool = poolOf(item)
    for (const r of item.rcpts) {
      const recipient = r.address.address
      out.push({
        v: 1,
        time,
        queueId: item.id,
        messageId: m.messageId,
        traceId: item.traceId,
        tenant: item.tenant,
        sender: item.mailFrom.address,
        lane: item.destination.lane ?? null,
        campaign,
        pool,
        id: eventId('queued', item.id, 0, recipient),
        type: 'queued',
        recipient,
        attempt: 0,
        destination: destination(item, null, null, null),
        source: null,
        reply: null,
      })
    }
  }
  return out
}

export type EndedType = 'delivered' | 'deferred' | 'bounced' | 'expired'

/** One `haraka:delivery:<type>` message as events, one per recipient. */
export function endedEvents(
  type: EndedType,
  m: RecipientsEnded & Partial<Pick<OutboundChannels['haraka:delivery:deferred'], 'nextAttemptAt'>>,
  now: number,
): DeliveryEvent[] {
  const item = m.item
  const time = iso(now)
  const campaign = campaignOf(item)
  const pool = m.pool ?? poolOf(item)
  const nextAttempt = m.nextAttemptAt === undefined ? {} : { nextAttempt: iso(m.nextAttemptAt) }
  return m.recipients.map((r) => ({
    v: 1,
    time,
    queueId: item.id,
    messageId: m.messageId,
    traceId: item.traceId,
    tenant: item.tenant,
    sender: item.mailFrom.address,
    lane: item.destination.lane ?? null,
    campaign,
    pool,
    id: eventId(type, item.id, m.attempt, r.address),
    type,
    recipient: r.address,
    attempt: m.attempt,
    destination: destination(item, r.host, r.host === null ? null : m.ip, m.site),
    source: m.source,
    reply: replyOf(r.reply),
    ...nextAttempt,
    ...(r.category && { category: r.category }),
  }))
}

/** `haraka:delivery:local` as events, one per recipient: the outcomes of the delivery step (store, LMTP-in). */
export function localEvents(m: LocalRecipientsEnded, now: number): DeliveryEvent[] {
  return m.recipients.map((r) => ({
    ...base(m.item, m.messageId, now),
    id: eventId(m.type, m.item.id, m.attempt, r.address),
    type: m.type,
    recipient: r.address,
    attempt: m.attempt,
    // an LMTP-in item's domain is `lmtp`, and a direct delivery's the first recipient's: the recipient's own is the one
    destination: {
      domain: r.address.slice(r.address.lastIndexOf('@') + 1),
      class: 'local',
      mx: null,
      ip: null,
      site: null,
    },
    source: null,
    reply: replyOf(r.reply),
    ...(m.nextAttemptAt === undefined ? {} : { nextAttempt: iso(m.nextAttemptAt) }),
    local: { account: r.account, mailbox: r.mailbox },
  }))
}

/** `haraka:dsn:queued` as events, one per recipient the notification reports on. */
export function dsnEvents(m: DsnChannels['haraka:dsn:queued'], now: number): DeliveryEvent[] {
  const dsnId = m.queued[0]?.id ?? ''
  return m.recipients.map((recipient) => ({
    ...base(m.item, m.messageId, now),
    // one notification per action and recipient, whichever attempt sent it
    id: eventId('dsn', m.item.id, 0, recipient, m.action),
    type: 'dsn',
    recipient,
    attempt: m.item.attempts + 1,
    destination: destination(m.item, null, null, null),
    source: null,
    reply: null,
    dsn: { action: m.action, queueId: dsnId },
  }))
}

/**
 * `haraka:fbl:report` as events, one per complaining recipient (one with recipient `""` when the reporter redacted
 * them). `queueId` is the transaction that sent the reported message, read from this server's `Received` field, and
 * `traceId` follows from it; both are `""` when the report does not show it.
 */
export function fblEvents(m: FblChannels['haraka:fbl:report'], now: number): DeliveryEvent[] {
  const r = m.report
  const txn = r.txn ?? ''
  const recipients = r.recipients.length > 0 ? r.recipients : ['']
  return recipients.map((recipient) => ({
    v: 1 as const,
    // the report's own transaction makes each report a distinct event, also when the reporter redacted everything
    id: eventId('fbl', txn, 0, recipient, m.txn),
    time: iso(now),
    type: 'fbl',
    queueId: txn,
    messageId: r.messageId,
    traceId: txn === '' ? '' : txn.slice(0, txn.lastIndexOf('.')).replace(/-/g, '').toLowerCase(),
    tenant: m.tenant,
    sender: r.originalMailFrom ?? '',
    recipient,
    attempt: 0,
    destination: {
      domain: recipient.slice(recipient.lastIndexOf('@') + 1),
      class: 'remote',
      mx: null,
      ip: null,
      site: null,
    },
    source: null,
    lane: null,
    campaign: null,
    pool: null,
    reply: null,
    fbl: {
      feedbackType: r.feedbackType,
      userAgent: r.userAgent,
      arrivalDate: r.arrivalDate,
      reportingMta: r.reportingMta,
      sourceIp: r.sourceIp,
    },
  }))
}
