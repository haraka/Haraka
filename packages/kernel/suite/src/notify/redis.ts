import net from 'node:net'
import type { AccountId, Cancellable } from 'haraka/core'
import type { ChangeBeacon, MailboxSet, Notifier } from '#store'
import {
  createRespParser,
  encodeCommand,
  type RedisEndpointOptions,
  RespError,
  type RespValue,
  redisEndpoint,
} from 'haraka/redis'
import { createOutbox, ignore, keepConnected, type RetryOptions } from './link.ts'
import { createSubscriptions, fromWire, toWire, type WireBeacon } from './subscriptions.ts'

export interface RedisNotifierOptions extends RedisEndpointOptions, RetryOptions {
  /** channel = prefix + account id (default `haraka:beacon:`) */
  readonly channelPrefix?: string
  /** PUBLISH commands kept while Redis is unreachable (default 10 000) */
  readonly queueLimit?: number
  /**
   * error replies (a failed AUTH) and protocol violations, after which the connection is dropped and retried, and
   * malformed or misrouted beacons, which are skipped
   */
  readonly onError?: (err: Error) => void
  /** each connection sends PING this often, and is dropped and retried when the last one has no reply (default 10 000) */
  readonly pingMs?: number
}

/**
 * Redis (or Valkey) pub/sub, one channel per account, over two connections: one PUBLISHes, one SUBSCRIBEs. Listeners
 * get a resync beacon (`isResyncBeacon`) when Redis confirms an account's SUBSCRIBE, which happens again after every
 * reconnect. `publish` never throws: while Redis is down, PUBLISH commands wait in a bounded queue.
 */
export function createRedisNotifier(opts: RedisNotifierOptions = {}): Notifier {
  const { host, port, username, password } = redisEndpoint(opts)
  const prefix = opts.channelPrefix ?? 'haraka:beacon:'
  const onError = opts.onError ?? ignore
  const auth = password === undefined ? '' : encodeCommand(username ? ['AUTH', username, password] : ['AUTH', password])
  const connect = () => net.connect(port, host)
  const ping = encodeCommand(['PING'])
  const pingMs = opts.pingMs ?? 10_000

  /**
   * A proxy or NAT can drop a connection without closing it (Docker's port forward can, across a Redis restart): a
   * subscriber would miss every beacon from then on, and a publisher lose them. RESP2 allows PING while subscribed.
   */
  const alive = (socket: net.Socket, onChunk: (chunk: Buffer) => void) => {
    let answered = true
    const timer = setInterval(() => {
      if (!answered) return void socket.destroy()
      answered = false
      socket.write(ping)
    }, pingMs).unref()
    socket.once('close', () => clearInterval(timer))
    return (chunk: Buffer) => {
      answered = true
      onChunk(chunk)
    }
  }

  /** RESP replies of one connection; an error reply or a protocol violation drops the connection */
  const replies = (socket: net.Socket, onReply: (value: RespValue) => void) => {
    const parse = createRespParser()
    return (chunk: Buffer) => {
      try {
        for (const value of parse(chunk)) {
          if (value instanceof RespError) {
            onError(value)
            return void socket.destroy()
          }
          onReply(value)
        }
      } catch (err) {
        onError(err as Error)
        socket.destroy()
      }
    }
  }

  // A port forward (Docker's) accepts connections while Redis is down, then closes them with whatever was written:
  // PUBLISH commands wait until Redis answered AUTH, or PING without a password, on this connection.
  let answered: net.Socket | null = null
  const publisher = keepConnected(
    connect,
    (socket) => {
      socket.write(auth || ping)
      return alive(
        socket,
        replies(socket, () => {
          if (answered === socket) return
          answered = socket
          outbox.flush(socket)
        }),
      )
    },
    opts,
  )
  const outbox = createOutbox(() => {
    const socket = publisher.socket()
    return socket === answered ? socket : null
  }, opts.queueLimit ?? 10_000)

  const channel = (account: string) => prefix + account
  let subscriber: ReturnType<typeof keepConnected> | undefined
  const subs = createSubscriptions({
    first: (account) => subscriber?.socket()?.write(encodeCommand(['SUBSCRIBE', channel(account)])),
    last: (account) => subscriber?.socket()?.write(encodeCommand(['UNSUBSCRIBE', channel(account)])),
  })
  const onPush = (value: RespValue) => {
    if (!Array.isArray(value)) return
    const [kind, ch, payload] = value as string[]
    const account = (ch as string).slice(prefix.length) as AccountId
    if (kind === 'subscribe') subs.resync(account)
    if (kind !== 'message') return
    // a shared Redis lets any client publish here: a bad payload is reported, the subscription kept
    let beacon: ChangeBeacon
    try {
      beacon = fromWire(JSON.parse(payload as string) as WireBeacon)
    } catch (err) {
      return onError(err as Error)
    }
    if (beacon.account !== account) return onError(new Error(`beacon for ${beacon.account} on ${ch}`))
    subs.deliver(beacon)
  }
  subscriber = keepConnected(
    connect,
    (socket) => {
      const channels = [...subs.accounts()].map(channel)
      socket.write(auth + (channels.length ? encodeCommand(['SUBSCRIBE', ...channels]) : ''))
      return alive(socket, replies(socket, onPush))
    },
    opts,
  )

  return {
    name: 'redis',
    async publish(beacon: ChangeBeacon) {
      outbox.send(encodeCommand(['PUBLISH', channel(beacon.account), JSON.stringify(toWire(beacon))]))
    },
    subscribe(account: AccountId, set: MailboxSet, listener: (b: ChangeBeacon) => void, signal?: Cancellable) {
      return subs.add(account, set, listener, signal)
    },
    async close() {
      publisher.close()
      subscriber?.close()
      subs.clear()
    },
  }
}
