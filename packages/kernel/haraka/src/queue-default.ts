import type { JsonValue, QueueId, Recipient, Reply, TraceId } from '#core'
import type { Destination, DirectDeliverHandle, EnqueueRequest, LocalOutcome, QueueItem, QueueStore } from '#queue'
import type { QueueReceipt } from './smtp/hooks.ts'
import type { DeliveryRules } from './smtp/session.ts'
import type { SmtpSession, SmtpTransaction } from './smtp/state.ts'

const FORBIDDEN_NOTE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Transaction notes as JSON (01 §10 C3): non-JSON values, cycles, and prototype-polluting keys are dropped. */
export function jsonNotes(notes: Record<string, unknown>): Record<string, JsonValue> {
  let hasKey = false
  for (const _ in notes) {
    hasKey = true
    break
  }
  if (!hasKey) return {}
  // the objects on the path from the root to the value being written: only a value already on it is a cycle, so an
  // object two keys share is written twice
  const path: unknown[] = []
  const text = JSON.stringify(notes, function (this: unknown, k, v: unknown) {
    if (FORBIDDEN_NOTE_KEYS.has(k)) return undefined
    if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') return undefined
    while (path.length > 0 && path.at(-1) !== this) path.pop()
    if (typeof v === 'object' && v !== null) {
      if (path.includes(v)) return undefined
      path.push(v)
    }
    return v
  })
  return JSON.parse(text) as Record<string, JsonValue>
}

const param = (v: string | true | undefined) => (typeof v === 'string' ? v : undefined)

/** Result of attempting direct-local delivery at end of DATA without touching the FS queue. */
export type DirectLocalResult =
  | { readonly kind: 'delivered'; readonly receipt: QueueReceipt }
  | { readonly kind: 'rejected'; readonly reply: Reply }
  | {
      readonly kind: 'fallback'
      /** Unsettled recipients to hand to the queue (`null` = enqueue all recipients). */
      readonly remaining: readonly Recipient[] | null
    }

const isSettled = (o: LocalOutcome | undefined): boolean =>
  o !== undefined && (o.outcome === 'stored' || o.outcome === 'forwarded' || o.outcome === 'discarded')

const wantsSuccessDsn = (r: Recipient): boolean =>
  typeof r.params.NOTIFY === 'string' && r.params.NOTIFY.toUpperCase().includes('SUCCESS')

/** RFC 5321 §4.2 / RFC 5429 §2.1.1: direct SMTP rejection lines must be printable ASCII (≤ 5 lines of 200 chars). */
function smtpSafeReply(r: Reply): Reply {
  const lines = r.lines
    .flatMap((l) => l.split(/\r?\n/))
    .map((l) => l.trim().slice(0, 200))
    .filter((l) => l !== '')
    .slice(0, 5)
  const ascii = lines.length > 0 && lines.every((l) => /^[\x20-\x7e]*$/.test(l))
  return ascii ? { ...r, lines } : { ...r, lines: ['Rejected by the recipient'] }
}

type DomainKind = Awaited<ReturnType<DeliveryRules['domain']>>

const domainOf = (rcpt: Recipient) => String(rcpt.address.host).toLowerCase()

/** The kind of each distinct recipient domain, looked up together: a transaction has up to `max_recipients`. */
async function domainKinds(
  rcpts: readonly Recipient[],
  rules: Pick<DeliveryRules, 'domain'>,
  signal: AbortSignal,
): Promise<Map<string, DomainKind>> {
  const domains = [...new Set(rcpts.map(domainOf))]
  const kinds = await Promise.all(domains.map((d) => rules.domain(d, signal)))
  return new Map(domains.map((d, i) => [d, kinds[i] as DomainKind]))
}

/** Whether every accepted recipient belongs to a local domain. */
export async function allLocalRecipients(
  rcpts: readonly Recipient[],
  rules: Pick<DeliveryRules, 'domain'>,
  signal: AbortSignal,
): Promise<boolean> {
  if (rcpts.length === 0) return false
  return [...(await domainKinds(rcpts, rules, signal)).values()].every((kind) => kind === 'local')
}

/**
 * Lever 4: deliver a non-relaying local-only transaction straight through `DeliverService` at end of DATA, skipping
 * the FS queue write/lease/read/unlink round-trip.
 *
 * Durability contract: returns `delivered` (leading to SMTP `250`) only after every recipient has durably settled as
 * `stored`, `forwarded`, or `discarded`. For a single-recipient permanent refusal (over-quota, Sieve reject), returns
 * `rejected` so SMTP refuses synchronously without backscatter. Any recipient that requested `NOTIFY=SUCCESS` goes
 * through the queue so the DSN reporter has a queued body to quote (never double-delivering). If any recipient defers
 * or `deliver` throws, returns `fallback` with only the unsettled recipients so zero mail is lost or double-delivered.
 */
export async function tryDirectLocal(
  direct: DirectDeliverHandle,
  session: SmtpSession,
  txn: SmtpTransaction,
  rules: Pick<DeliveryRules, 'domain'>,
  signal: AbortSignal,
): Promise<DirectLocalResult> {
  if (txn.relaying) return { kind: 'fallback', remaining: null }
  const rcpts = txn.rcpts
  if (rcpts.some(wantsSuccessDsn)) return { kind: 'fallback', remaining: null }
  if (!(await allLocalRecipients(rcpts, rules, signal))) return { kind: 'fallback', remaining: null }
  const ret = param(txn.mailParams.RET)
  const envid = param(txn.mailParams.ENVID)
  const body = txn.body as NonNullable<SmtpTransaction['body']>
  const now = Date.now()
  const firstDomain = String(rcpts[0]?.address.host ?? '').toLowerCase()
  const item: QueueItem = {
    id: txn.id as string as QueueId,
    traceId: txn.traceId as TraceId,
    tenant: txn.tenant,
    destination: { class: 'local', domain: firstDomain, transport: 'store', relay: null },
    mailFrom: txn.mailFrom as NonNullable<SmtpTransaction['mailFrom']>,
    mailParams: txn.mailParams,
    rcpts: rcpts.map((r) => ({ address: r.address, params: r.params, status: 'pending', attempts: 0 })),
    notes: jsonNotes(txn.notes.legacy),
    origin: { session: session.id, txn: txn.id, remoteIp: session.remote.ip, auth: session.auth },
    size: body.size,
    queuedAt: now,
    nextAttemptAt: now,
    attempts: 0,
    tlsPolicy: null,
    tlsAttempts: [],
    dsn: {
      ...(ret === 'FULL' || ret === 'HDRS' ? { ret } : {}),
      ...(envid === undefined ? {} : { envid }),
    },
    priority: 0,
  }
  let outcomes: ReadonlyMap<string, LocalOutcome>
  try {
    outcomes = await direct.deliver.deliver(item, { open: async () => body.stream() }, signal)
  } catch (err) {
    if (signal.aborted) throw err
    return { kind: 'fallback', remaining: null }
  }
  if (rcpts.length === 1) {
    const only = rcpts[0] as Recipient
    const o = outcomes.get(only.address.address)
    if (isSettled(o)) return { kind: 'delivered', receipt: { id: item.id, text: `Delivered (${txn.id})` } }
    if (o?.outcome === 'rejected') return { kind: 'rejected', reply: smtpSafeReply(o.reply) }
    return { kind: 'fallback', remaining: null }
  }
  const remaining: Recipient[] = []
  let allRejected = true
  let firstRejected: Reply | null = null
  for (const r of rcpts) {
    const o = outcomes.get(r.address.address)
    if (isSettled(o)) {
      allRejected = false
      continue
    }
    if (o?.outcome === 'rejected') {
      firstRejected ??= o.reply
      remaining.push(r)
      continue
    }
    allRejected = false
    remaining.push(r)
  }
  if (remaining.length === 0) {
    return { kind: 'delivered', receipt: { id: item.id, text: `Delivered (${txn.id})` } }
  }
  if (allRejected && firstRejected !== null) return { kind: 'rejected', reply: smtpSafeReply(firstRejected) }
  return { kind: 'fallback', remaining }
}

/**
 * The core `queue`/`queue_outbound` default (00 §3.2.7, 07 §4.1): recipients in our local domains go to the `local`
 * class (the delivery step), the rest to `remote` per recipient domain. Without a delivery step every recipient goes to
 * `remote`, as v3 sent all mail to outbound, where a `route` hook (queue/lmtp) delivers the local ones. Resolves
 * once the queue store made it durable.
 */
export function defaultEnqueue(queue: QueueStore, rules: Pick<DeliveryRules, 'domain' | 'localDelivery'>) {
  return async (
    session: SmtpSession,
    txn: SmtpTransaction,
    signal: AbortSignal,
    onlyRcpts?: readonly Recipient[],
  ): Promise<QueueReceipt> => {
    const accepted = onlyRcpts ?? txn.rcpts
    const kinds = rules.localDelivery ? await domainKinds(accepted, rules, signal) : null
    const rcpts: EnqueueRequest['rcpts'][number][] = accepted.map((rcpt) => {
      const domain = domainOf(rcpt)
      const destination: Destination =
        kinds?.get(domain) === 'local'
          ? { class: 'local', domain, transport: 'store', relay: null }
          : { class: 'remote', domain, transport: 'smtp', relay: null }
      return { address: rcpt.address, params: rcpt.params, destination }
    })
    const ret = param(txn.mailParams.RET)
    const envid = param(txn.mailParams.ENVID)
    const body = txn.body as NonNullable<SmtpTransaction['body']>
    const items = await queue.enqueue(
      {
        traceId: txn.traceId as TraceId,
        tenant: txn.tenant,
        mailFrom: txn.mailFrom as NonNullable<SmtpTransaction['mailFrom']>,
        mailParams: txn.mailParams,
        rcpts,
        notes: jsonNotes(txn.notes.legacy),
        origin: { session: session.id, txn: txn.id, remoteIp: session.remote.ip, auth: session.auth },
        dsn: {
          ...(ret === 'FULL' || ret === 'HDRS' ? { ret } : {}),
          ...(envid === undefined ? {} : { envid }),
        },
        body: body.stream(),
      },
      signal,
    )
    return { id: (items[0] as QueueItem).id, text: `Message Queued (${txn.id})` }
  }
}
