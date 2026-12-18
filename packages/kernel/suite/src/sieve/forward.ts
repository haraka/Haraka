import { randomBytes } from 'node:crypto'
import type { AccountId, Address, Cancellable, DomainName, PrincipalId, QueueId, TraceId } from 'haraka/core'
import { type ForwardRequest, toAddress } from '#deliver'
import { senderVerified } from 'haraka/queue'
import type { Destination, QueueItem, QueueStore } from 'haraka/queue'
import { type SrsOptions, srsForward } from 'haraka/queue'
import type { OutgoingMessage } from '@haraka/sieve'
import { type DkimKeyStore, signAuthored } from 'haraka/outbound'

/** Marks a message a Sieve redirect sent on; the runner drops a redirect of a message already marked by the account. */
export const REDIRECT_HEADER = 'X-Haraka-Sieve-Redirect'

/**
 * Seals a message this server forwards (ARC, RFC 8617; `createArcSealer` in haraka/mailauth): it reads the body as it
 * goes out and returns the header block for its top, or null when nothing was sealed.
 */
export type ForwardSeal = (input: {
  readonly item: QueueItem
  readonly body: ReadableStream<Uint8Array>
  readonly signal?: Cancellable
}) => Promise<string | null>

export interface QueueSendOptions {
  /** Read on each send, so a queue that starts later is picked up. */
  readonly queue: () => QueueStore | undefined
  /** Where a recipient goes; default `remote` by its domain. */
  readonly route?: (rcpt: Address) => Destination | Promise<Destination>
  /** Rewrites the sender of forwarded mail; without it the original sender is kept. */
  readonly srs?: SrsOptions & {
    /** Senders in these domains are ours and are not rewritten. */
    readonly local?: (domain: string) => boolean | Promise<boolean>
  }
  /**
   * Seals every forwarded message (aliases, list members, Sieve redirects); without it none is sealed. The sealer
   * reads the body, so `body()` is called twice.
   */
  readonly seal?: ForwardSeal
  /**
   * Signs the vacation responses and notifications `createQueueSender` sends (the user's mail) for their From domain;
   * a redirect is someone else's message and is not signed.
   */
  readonly dkimKeys?: () => DkimKeyStore | undefined
}

const remote = (rcpt: Address): Destination => ({
  class: 'remote',
  domain: rcpt.host ?? '',
  transport: 'smtp',
  relay: null,
})

function prefixed(header: string, body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const head = new TextEncoder().encode(header)
  const reader = body.getReader()
  let sent = false
  return new ReadableStream({
    async pull(c) {
      if (!sent) {
        sent = true
        c.enqueue(head)
        return
      }
      const r = await reader.read()
      if (r.done) c.close()
      else c.enqueue(r.value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

function queueOf(opts: QueueSendOptions): QueueStore {
  const q = opts.queue()
  if (!q) throw new Error('the outbound queue is not running')
  return q
}

/** Backscatter rule: an unverified sender must never get `NOTIFY=SUCCESS` or `RET=FULL`. */
function effectiveRedirectDsn(
  req: ForwardRequest,
  verified: boolean,
): { readonly notify?: string; readonly ret?: 'FULL' | 'HDRS' } {
  let notify = req.notify
  let ret = req.ret
  if (!verified) {
    if (notify) {
      const parts = notify
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter((s) => s && s !== 'SUCCESS')
      notify = parts.length ? parts.join(',') : 'NEVER'
    }
    if (ret === 'FULL') ret = 'HDRS'
  }
  return { ...(notify !== undefined && { notify }), ...(ret !== undefined && { ret }) }
}

/**
 * Deliver's `forward` seam: Sieve redirects and directory forwards go to the outbound queue, with an SRS-rewritten
 * envelope sender when `srs` is set (RFC 5228 §4.2 leaves the sender to the implementation; SPF needs a rewrite).
 */
export function createQueueForward(
  opts: QueueSendOptions,
): (req: ForwardRequest, signal?: Cancellable) => Promise<readonly QueueId[]> {
  const route = opts.route ?? remote
  return async (req, signal) => {
    const sender = req.item.mailFrom.address
    const domain = sender.slice(sender.lastIndexOf('@') + 1)
    const verified = senderVerified(req.item)
    const rewritten =
      opts.srs && sender && !(await opts.srs.local?.(domain)) ? srsForward(sender, opts.srs, verified) : sender
    const mark = req.reason === 'redirect' && req.account ? `${REDIRECT_HEADER}: ${req.account}\r\n` : ''
    // a fresh reader on each call: a large message is re-read from its source
    const outgoing = async () => {
      const body = await req.body()
      return mark ? prefixed(mark, body) : body
    }
    // the seal covers the message as it goes out, mark included, and goes on top of it; a sealer that throws is a
    // bug, and the forward still goes on
    const seal = opts.seal
      ? await opts.seal({ item: req.item, body: await outgoing(), signal }).catch(() => null)
      : null
    const { notify, ret } = effectiveRedirectDsn(req, verified)
    const mailParams = ret ? { ...req.item.mailParams, RET: ret } : req.item.mailParams
    const dsn = ret ? { ...req.item.dsn, ret } : req.item.dsn
    const body = await outgoing()
    const items = await queueOf(opts).enqueue(
      {
        traceId: req.item.traceId,
        tenant: req.item.tenant,
        mailFrom: toAddress(rewritten),
        mailParams,
        rcpts: await Promise.all(
          req.to.map(async (to) => {
            const a = toAddress(to)
            const params: Record<string, string> = notify ? { NOTIFY: notify } : {}
            return { address: a, params, destination: await route(a) }
          }),
        ),
        notes: { ...req.item.notes, forward: { reason: req.reason, from: req.item.id, account: req.account } },
        origin: req.item.origin,
        dsn,
        body: seal ? prefixed(seal, body) : body,
      },
      signal,
    )
    return items.map((i) => i.id)
  }
}

/** The runner's `send` seam: vacation responses and notifications as new outbound queue items. */
export function createQueueSender(
  opts: QueueSendOptions,
): (m: OutgoingMessage, account: AccountId, signal?: Cancellable) => Promise<void> {
  const route = opts.route ?? remote
  return async (m, account, signal) => {
    const keys = m.kind === 'redirect' ? undefined : opts.dkimKeys?.()
    const bytes = keys ? (await signAuthored(m.bytes, keys, signal)).message : m.bytes
    await queueOf(opts).enqueue(
      {
        traceId: randomBytes(8).toString('hex') as TraceId,
        tenant: null,
        mailFrom: toAddress(m.from),
        mailParams: {},
        rcpts: await Promise.all(
          m.to.map(async (to) => {
            const a = toAddress(to)
            // RFC 5230 §5.1: NOTIFY=NEVER, so a response that fails does not bounce
            const params: Record<string, string> = m.kind === 'vacation' ? { NOTIFY: 'NEVER' } : {}
            return { address: a, params, destination: await route(a) }
          }),
        ),
        notes: { sieve: { kind: m.kind, account } },
        origin: {
          session: null,
          txn: null,
          remoteIp: null,
          auth: {
            principal: account as string as PrincipalId,
            account,
            username: account,
            authzid: null,
            mechanism: 'sieve',
            credential: 'external',
            tenant: null,
            domain: null as DomainName | null,
          },
        },
        dsn: {},
        body: new ReadableStream({
          start(c) {
            c.enqueue(bytes)
            c.close()
          },
        }),
      },
      signal,
    )
  }
}
