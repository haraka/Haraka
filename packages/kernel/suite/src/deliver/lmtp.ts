import os from 'node:os'
import type { Address, EsmtpParams, QueueId, Reply, TraceId, TransactionId } from 'haraka/core'
import { Spool, SpoolPause } from 'haraka/core/spool'
import type { QueueItem } from 'haraka/queue'
import {
  advertise,
  chunking,
  createExtensionRegistry,
  createServerEngine,
  eightBitMime,
  enhancedStatusCodes,
  pipelining,
  size,
  smtpUtf8,
  type SmtpServerEvent,
  type SmtpServerInput,
  TOO_MANY_CONNECTIONS,
} from '@haraka/smtp'
import type { DriverConnection, ProtocolHandler } from 'haraka/wire'
import { toAddress } from './address.ts'
import { eventMessageId, localSubscribed, publishLocal } from './events.ts'
import type { DeliverService, RecipientOutcome } from './index.ts'
import type { MessageSource } from 'haraka/queue'
import { streamOf } from './message.ts'
import type { TrustedAuthserv } from '../auth-results.ts'
import { forgedAuthResults, mapFieldsOf } from '../header-fields.ts'
import { reply } from './replies.ts'
import { SENDER_AUTH_NOTE } from 'haraka/queue'

export interface LmtpHandlerOptions {
  readonly deliver: DeliverService
  /** This server's name, for the banner and LHLO. */
  readonly me: string
  /** Default 50 MiB. */
  readonly maxMessageBytes?: number
  /**
   * Bytes of a message kept in memory (deliver.ini `max_in_memory`, default 1 MiB); the rest goes to the encrypted
   * spool while it arrives, as the SMTP session does past `spool_after`.
   */
  readonly maxInMemory?: number
  /** Where to spool (connection.ini `spool_dir`); default the OS temp directory. */
  readonly spoolDir?: string
  /** RCPT-time check (RFC 2033 §4.2 lets the server refuse a recipient early); null accepts. Default: accept all. */
  readonly checkRcpt?: (rcpt: Address, signal: AbortSignal) => Promise<Reply | null>
  /** RCPT commands per transaction, then 452 4.5.3 (smtp.ini `max_recipients`); 0 no limit. Default 1000. */
  readonly maxRecipients?: number
  readonly now?: () => number
  /**
   * RFC 8601 §5: fields claiming this server's authserv-id are renamed to Original-Authentication-Results, as on SMTP,
   * unless the front MTA goes by it too; readers then trust the front's field on top.
   */
  readonly authserv?: Pick<TrustedAuthserv, 'own' | 'front'>
}

interface Txn {
  readonly id: TransactionId
  readonly from: Address
  readonly params: EsmtpParams
  readonly rcpts: { readonly address: Address; readonly params: EsmtpParams }[]
  /** The message so far: in memory up to `maxInMemory`, then in the encrypted spool. */
  readonly chunks: Uint8Array[]
  spool: Spool | null
  size: number
  tooLarge: boolean
  /** Stops reading the socket while the spool is behind. */
  readonly pause: SpoolPause
}

interface State {
  count: number
  txn: Txn | null
}

type Conn = DriverConnection<SmtpServerInput>

const lmtpReply = (rcpt: Address, o: RecipientOutcome | undefined): Reply => {
  if (o === undefined) return reply(451, '4.3.0', `<${rcpt.address}> no outcome, try again later`)
  if (o.outcome === 'rejected' || o.outcome === 'deferred') return o.reply
  return reply(250, '2.0.0', `<${rcpt.address}> delivered`)
}

const SPOOL_FAILED = reply(452, '4.3.1', 'Insufficient system storage, try again later')

/**
 * LMTP-in (RFC 2033): the SMTP engine in `lmtp` mode, delivering each message straight through the DeliverService
 * and answering one reply per accepted recipient after the data. Nothing is queued: a deferred recipient gets its
 * 4xx and the LMTP client retries. A message past `maxInMemory` is spooled (encrypted, unlinked) as it arrives, so
 * memory per connection stays bounded.
 */
export function createLmtpHandler(opts: LmtpHandlerOptions): ProtocolHandler<SmtpServerInput, SmtpServerEvent> {
  const maxBytes = opts.maxMessageBytes ?? 50 * 1024 * 1024
  const maxRecipients = opts.maxRecipients ?? 1000
  const maxInMemory = opts.maxInMemory ?? 1 << 20
  const spoolDir = opts.spoolDir ?? os.tmpdir()
  const now = opts.now ?? Date.now
  const extensions = createExtensionRegistry([
    pipelining,
    eightBitMime,
    smtpUtf8,
    size(maxBytes),
    enhancedStatusCodes,
    chunking,
  ])
  const states = new WeakMap<Conn, State>()
  const send = (conn: Conn, r: Reply) => conn.submit({ type: 'reply', reply: r })
  /** A transaction that will not finish (LHLO, MAIL, RSET, a close): its spool is released. */
  const discard = (s: State) => {
    const txn = s.txn
    s.txn = null
    void txn?.spool?.close()
  }

  /** One chunk of the data: memory up to `maxInMemory`, then the spool; the reader stops while the disk is behind. */
  function receive(txn: Txn, bytes: Uint8Array): void {
    if (txn.spool === null && txn.size + bytes.byteLength > maxInMemory) {
      txn.spool = new Spool(spoolDir)
      for (const c of txn.chunks) txn.spool.write(c)
      txn.chunks.length = 0
    }
    if (txn.spool !== null) {
      txn.spool.write(bytes)
      txn.pause.check(txn.spool)
    } else txn.chunks.push(bytes)
    txn.size += bytes.byteLength
  }

  async function finish(conn: Conn, txn: Txn): Promise<void> {
    const { spool, rcpts } = txn
    if (txn.tooLarge) {
      conn.submit({ type: 'lmtp-replies', replies: rcpts.map(() => reply(552, '5.3.4', 'Message too big')) })
      return
    }
    if (spool !== null) {
      try {
        await spool.end()
      } catch (err) {
        conn.log.error(`message spool failed: ${(err as Error).message}`, err as Error)
        conn.submit({ type: 'lmtp-replies', replies: rcpts.map(() => SPOOL_FAILED) })
        return
      }
    }
    const item: QueueItem = {
      id: txn.id as string as QueueId,
      traceId: txn.id as string as TraceId,
      tenant: null,
      destination: { class: 'local', domain: 'lmtp', transport: 'lmtp-in', relay: null },
      mailFrom: txn.from,
      mailParams: txn.params,
      rcpts: rcpts.map((r) => ({ address: r.address, params: r.params, status: 'pending', attempts: 0 })),
      // the front MTA is a trusted relay: it accepted the mail and owns the backscatter policy
      notes: { [SENDER_AUTH_NOTE]: { verified: true, by: 'relay', spf: null } },
      origin: { session: conn.id, txn: txn.id, remoteIp: conn.info.remote.ip, auth: null },
      size: txn.size,
      queuedAt: now(),
      nextAttemptAt: now(),
      attempts: 0,
      tlsPolicy: null,
      tlsAttempts: [],
      dsn: {},
      priority: 0,
    }
    // deliver re-reads the message for each pass: from the spool, or from the chunks held in memory
    const raw = spool !== null ? async () => spool.stream() : async () => streamOf(txn.chunks)
    const own = opts.authserv?.own()
    const open =
      own === undefined || opts.authserv?.front() === own
        ? raw
        : async () => mapFieldsOf(await raw(), forgedAuthResults(own))
    const body: MessageSource = { open }
    let outcomes: ReadonlyMap<string, RecipientOutcome> = new Map()
    try {
      outcomes = await opts.deliver.deliver(item, body, conn.signal)
    } catch (err) {
      if (conn.signal.aborted) return
      conn.log.error('delivery failed', err as Error)
    }
    const replies = rcpts.map((r) => lmtpReply(r.address, outcomes.get(r.address.address)))
    conn.submit({ type: 'lmtp-replies', replies })
    if (localSubscribed()) {
      // the LMTP client owns a refused or deferred message from here: it bounces or retries it
      const failed = rcpts.flatMap((r, i) => {
        const why = replies[i] as Reply
        return why.code >= 400 ? [{ address: r.address.address, reply: why, account: null, mailbox: null }] : []
      })
      if (failed.length === 0) return
      const messageId = await eventMessageId(open)
      for (const type of ['bounced', 'deferred'] as const)
        publishLocal({
          type,
          item,
          attempt: 1,
          messageId,
          recipients: failed.filter((f) => f.reply.code >= 500 === (type === 'bounced')),
        })
    }
  }

  return {
    refuse: () => Buffer.from(TOO_MANY_CONNECTIONS),
    createEngine: () =>
      createServerEngine({
        mode: 'lmtp',
        extensions,
        maxCommandLine: 512,
        // the SMTP listener's default: a line it accepted must not be wrapped on the way to the store
        maxDataLine: 1000,
        maxMessageBytes: maxBytes,
        maxErrors: 10,
        limits: maxRecipients > 0 ? { RCPTMAX: maxRecipients } : {},
        bareLineEndings: 'reject',
        earlyTalkerDelayMs: 0,
      }),
    onOpen(conn) {
      states.set(conn, { count: 0, txn: null })
      conn.submit({ type: 'banner', reply: reply(220, '2.0.0', `${opts.me} LMTP ready`) })
    },
    async onEvent(ev, conn) {
      const s = states.get(conn) as State
      switch (ev.type) {
        case 'protocol-error':
          if (ev.error === 'message-too-large' && s.txn) s.txn.tooLarge = true
          conn.log.info(`protocol error ${ev.error}`)
          return
        case 'closed':
          void s.txn?.spool?.close()
          return
        case 'auth-response':
          return
        case 'data': {
          const txn = s.txn as Txn
          if (!txn.tooLarge) receive(txn, ev.bytes)
          if (!ev.last) return
          s.txn = null
          return finish(conn, txn).finally(() => txn.spool?.close())
        }
      }
      const c = ev.command
      switch (c.verb) {
        case 'LHLO':
          discard(s)
          return send(conn, reply(250, '2.0.0', [opts.me, ...advertise(extensions, conn.info)]))
        case 'MAIL': {
          const id = `${conn.id}.${++s.count}` as TransactionId
          conn.rebind({ txn_id: id })
          discard(s)
          s.txn = {
            id,
            from: toAddress(c.from.raw),
            params: c.params,
            rcpts: [],
            chunks: [],
            spool: null,
            size: 0,
            tooLarge: false,
            pause: new SpoolPause(conn),
          }
          return send(conn, reply(250, '2.1.0', `<${c.from.raw}> sender ok`))
        }
        case 'RCPT': {
          const address = toAddress(c.to.raw)
          const refused = opts.checkRcpt ? await opts.checkRcpt(address, conn.signal) : null
          if (refused) return send(conn, refused)
          s.txn?.rcpts.push({ address, params: c.params })
          return send(conn, reply(250, '2.1.5', `<${address.address}> recipient ok`))
        }
        case 'DATA':
          return send(conn, reply(354, '2.0.0', 'End data with <CR><LF>.<CR><LF>'))
        case 'BDAT':
          if (!c.last) return send(conn, reply(250, '2.0.0', `${c.size} octets received`))
          return
        case 'RSET':
          discard(s)
          return send(conn, reply(250, '2.0.0', 'OK'))
        case 'NOOP':
          return send(conn, reply(250, '2.0.0', 'OK'))
        case 'QUIT':
          return send(conn, reply(221, '2.0.0', `${opts.me} closing connection`))
        case 'VRFY':
          return send(conn, reply(252, '2.5.2', 'Cannot VRFY user, but will accept message'))
        default:
          return send(conn, reply(502, '5.5.1', 'Command not implemented'))
      }
    },
  }
}
