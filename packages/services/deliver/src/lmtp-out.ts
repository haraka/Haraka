import type { Address, Logger, Reply } from '@haraka/core'
import type {
  DeliveryReport,
  OutboundTransport,
  QueueItem,
  QueueRecipient,
  RecipientOutcome as TransportOutcome,
} from '@haraka/queue'
import { createClientEngine, type SmtpClientEvent, type SmtpClientInput, type SmtpCommand } from '@haraka/smtp'
import { createWireDriver, type DriverConnection, type WireDriver } from '@haraka/wire'
import type { LmtpStoreTarget } from './index.ts'
import { reply } from './replies.ts'

export interface LmtpStoreTransportOptions {
  readonly target: LmtpStoreTarget
  /** Our name in LHLO. */
  readonly me: string
  /** Transport name for routing (`Destination.transport`). Default `lmtp-store`. */
  readonly name?: string
  readonly driver?: WireDriver
}

const LOST = reply(451, '4.4.2', 'Connection to the mail store lost')

const path = (a: Address) => ({ raw: a.address, utf8: /\P{ASCII}/u.test(a.address) })

/**
 * Level A (07 §4.2): hand local mail to an external store over LMTP (Dovecot, Cyrus, Stalwart, WildDuck). One
 * connection per attempt; per-recipient replies after DATA map to per-recipient outcomes.
 */
export function createLmtpStoreTransport(opts: LmtpStoreTransportOptions): OutboundTransport {
  const { target, me } = opts
  if (target.tls) throw new Error('LMTP to a store over TLS is not built yet; use a local socket or a private network')
  const driver = opts.driver ?? createWireDriver()

  return {
    name: opts.name ?? 'lmtp-store',
    async deliver(item, _mx, _tls, body, log, signal) {
      const rcpts = item.rcpts.filter((r) => r.status === 'pending' || r.status === 'deferred')
      const started = Date.now()
      const session = lmtpSession(item, rcpts, body, me, target.pipelining, log)
      try {
        await driver.connect({ host: target.host, port: target.port }, session.handler, log, signal)
      } catch (err) {
        log.warn(`LMTP store ${target.host}:${target.port} unreachable`, err as Error)
        session.fail(reply(451, '4.4.1', 'Mail store unreachable'))
      }
      const results = await session.done
      const delivered = results.filter((r) => r.outcome === 'delivered').map((r) => r.rcpt)
      const report: DeliveryReport | null = delivered.length
        ? {
            host: target.host,
            ip: session.remoteIp ?? '',
            response: (results.find((r) => r.outcome === 'delivered') as TransportOutcome).reply,
            delayMs: Date.now() - started,
            port: target.port,
            mode: 'LMTP',
            delivered,
            secured: false,
            authenticated: false,
            tls: null,
          }
        : null
      return { results, report }
    },
  }
}

function lmtpSession(
  item: QueueItem,
  rcpts: readonly QueueRecipient[],
  body: ReadableStream<Uint8Array>,
  me: string,
  pipelining: boolean,
  log: Logger,
) {
  const outcome = new Map<QueueRecipient, Reply>()
  const accepted: QueueRecipient[] = []
  let rcptReplies = 0
  let settle: (r: TransportOutcome[]) => void = () => {}
  const done = new Promise<TransportOutcome[]>((resolve) => {
    settle = resolve
  })
  let finished = false
  let remoteIp: string | null = null

  const finish = () => {
    if (finished) return
    finished = true
    settle(
      rcpts.map((rcpt) => {
        const r = outcome.get(rcpt) ?? LOST
        return { rcpt, reply: r, outcome: r.code < 300 ? 'delivered' : r.code < 500 ? 'deferred' : 'bounced' }
      }),
    )
  }
  const fail = (r: Reply) => {
    for (const rcpt of rcpts) if (!outcome.has(rcpt)) outcome.set(rcpt, r)
    finish()
  }
  const send = (conn: DriverConnection<SmtpClientInput>, commands: SmtpCommand[]) =>
    conn.submit({ type: 'send', commands })
  const rcptCommand = (r: QueueRecipient): SmtpCommand => ({ verb: 'RCPT', to: path(r.address), params: r.params })
  const quit = (conn: DriverConnection<SmtpClientInput>) => {
    finish()
    send(conn, [{ verb: 'QUIT' }])
  }

  const handler = {
    createEngine: () => createClientEngine({ mode: 'lmtp', helo: me, maxReplyLines: 100 }),
    onOpen(conn: DriverConnection<SmtpClientInput>) {
      remoteIp = conn.info.remote.ip
    },
    onEvent(ev: SmtpClientEvent, conn: DriverConnection<SmtpClientInput>) {
      switch (ev.type) {
        case 'greeting':
          if (ev.reply.code !== 220) {
            fail(ev.reply)
            return conn.close('greeting refused')
          }
          return send(conn, [{ verb: 'LHLO', host: me }])
        case 'capabilities': {
          const mail: SmtpCommand = { verb: 'MAIL', from: path(item.mailFrom), params: item.mailParams }
          return send(conn, pipelining ? [mail, ...rcpts.map(rcptCommand)] : [mail])
        }
        case 'reply':
          switch (ev.command) {
            case 'LHLO':
            case 'MAIL':
              if (ev.reply.code >= 300) {
                fail(ev.reply)
                return quit(conn)
              }
              if (!pipelining && rcpts[0]) send(conn, [rcptCommand(rcpts[0])])
              return
            case 'RCPT': {
              const rcpt = rcpts[rcptReplies++]
              if (!rcpt) return
              if (ev.reply.code < 300) accepted.push(rcpt)
              else outcome.set(rcpt, ev.reply)
              const next = rcpts[rcptReplies]
              if (next) {
                if (!pipelining) send(conn, [rcptCommand(next)])
                return
              }
              if (!accepted.length) return quit(conn)
              return send(conn, [{ verb: 'DATA' }])
            }
            case 'DATA':
              if (ev.reply.code === 354) return conn.submit({ type: 'data', source: body, chunking: false })
              fail(ev.reply)
              return quit(conn)
            default:
              return
          }
        case 'lmtp-replies':
          for (const [i, r] of ev.replies.entries()) {
            const rcpt = accepted[i]
            if (rcpt) outcome.set(rcpt, r)
          }
          if (ev.replies.length >= accepted.length) return quit(conn)
          return
        case 'closed':
          if (!finished) log.warn(`LMTP store closed the connection${ev.error ? `: ${ev.error.message}` : ''}`)
          return fail(LOST)
        default:
          return
      }
    },
  }
  return {
    handler,
    done,
    fail,
    get remoteIp() {
      return remoteIp
    },
  }
}
