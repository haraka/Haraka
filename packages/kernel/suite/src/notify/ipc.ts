import fsp from 'node:fs/promises'
import net from 'node:net'
import type { AccountId, Cancellable } from 'haraka/core'
import type { ChangeBeacon, MailboxSet, Notifier } from '#store'
import { createOutbox, ignore, keepConnected, type Link, lineSplitter, type RetryOptions } from './link.ts'
import { createSubscriptions, fromWire, toWire, type WireBeacon } from './subscriptions.ts'

/**
 * Wire format, one JSON object per line. Client to hub: `{"t":"sub","account":…}`, `{"t":"unsub","account":…}`,
 * `{"t":"pub","b":<beacon>}`. Hub to client: `{"t":"subbed","account":…}` once the subscription is active, and
 * `{"t":"beacon","b":<beacon>}`. A beacon's `modseq` is a decimal string.
 */
type ClientFrame =
  | { readonly t: 'sub' | 'unsub'; readonly account: string }
  | { readonly t: 'pub'; readonly b: WireBeacon }
type HubFrame = { readonly t: 'subbed'; readonly account: string } | { readonly t: 'beacon'; readonly b: WireBeacon }

const frame = (f: ClientFrame | HubFrame) => `${JSON.stringify(f)}\n`

/** Bytes the hub queues for one client: one that stops reading is dropped, and resyncs when it reconnects. */
export const MAX_PEER_BUFFER = 1024 * 1024

export interface IpcNotifierHub {
  readonly socketPath: string
  close(): Promise<void>
}

const probe = (socketPath: string) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect(socketPath)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })

/**
 * The hub one process runs (the supervisor): it forwards each published beacon to every client subscribed to the
 * beacon's account, the publisher included, and passes it to `onPublish` (the supervisor's search indexer). A socket
 * file left by a dead hub is replaced; a live one is an error.
 */
export async function createIpcNotifierHub(opts: {
  readonly socketPath: string
  readonly onPublish?: (beacon: ChangeBeacon) => void
}): Promise<IpcNotifierHub> {
  const { socketPath } = opts
  if (await probe(socketPath)) throw new Error(`notifier hub: ${socketPath} is in use`)
  await fsp.rm(socketPath, { force: true })
  const byAccount = new Map<string, Set<net.Socket>>()
  const sockets = new Set<net.Socket>()

  const handle = (socket: net.Socket, accounts: Set<string>, f: ClientFrame) => {
    if (f.t === 'pub') {
      const line = frame({ t: 'beacon', b: f.b })
      for (const peer of byAccount.get(f.b.account) ?? [])
        if (peer.writableLength > MAX_PEER_BUFFER) peer.destroy()
        else peer.write(line)
      opts.onPublish?.(fromWire(f.b))
      return
    }
    const peers = byAccount.get(f.account) ?? new Set()
    if (f.t === 'sub') {
      byAccount.set(f.account, peers.add(socket))
      accounts.add(f.account)
      socket.write(frame({ t: 'subbed', account: f.account }))
      return
    }
    peers.delete(socket)
    accounts.delete(f.account)
    if (!peers.size) byAccount.delete(f.account)
  }

  const server = net.createServer((socket) => {
    const accounts = new Set<string>()
    sockets.add(socket)
    const split = lineSplitter((line) => {
      handle(socket, accounts, JSON.parse(line) as ClientFrame)
    })
    socket.on('data', (chunk: Buffer) => {
      try {
        split(chunk)
      } catch {
        socket.destroy()
      }
    })
    socket.on('error', ignore)
    socket.on('close', () => {
      sockets.delete(socket)
      for (const account of accounts) handle(socket, accounts, { t: 'unsub', account })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  await fsp.chmod(socketPath, 0o600)
  return {
    socketPath,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve))
      for (const socket of sockets) socket.destroy()
      await closed
    },
  }
}

export interface IpcNotifierOptions extends RetryOptions {
  readonly socketPath: string
  /** frames kept while the hub is unreachable (default 10 000) */
  readonly queueLimit?: number
}

/**
 * A client of the hub, one per protocol or store process. Listeners get a resync beacon (`isResyncBeacon`) once the
 * hub confirms an account's subscription, which happens again after every reconnect. `publish` never throws: while
 * the hub is down, frames wait in a bounded queue.
 */
export function createIpcNotifier(opts: IpcNotifierOptions): Notifier {
  let link: Link | undefined
  const outbox = createOutbox(() => link?.socket(), opts.queueLimit ?? 10_000)
  const subs = createSubscriptions({
    first: (account) => link?.socket()?.write(frame({ t: 'sub', account })),
    last: (account) => link?.socket()?.write(frame({ t: 'unsub', account })),
  })
  const onFrame = (f: HubFrame) => {
    if (f.t === 'subbed') subs.resync(f.account as AccountId)
    else subs.deliver(fromWire(f.b))
  }
  link = keepConnected(
    () => net.connect(opts.socketPath),
    (socket) => {
      for (const account of subs.accounts()) socket.write(frame({ t: 'sub', account }))
      outbox.flush(socket)
      const split = lineSplitter((line) => {
        onFrame(JSON.parse(line) as HubFrame)
      })
      return (chunk: Buffer) => {
        try {
          split(chunk)
        } catch {
          socket.destroy()
        }
      }
    },
    opts,
  )
  return {
    name: 'ipc',
    async publish(beacon: ChangeBeacon) {
      outbox.send(frame({ t: 'pub', b: toWire(beacon) }))
    },
    subscribe(account: AccountId, set: MailboxSet, listener: (b: ChangeBeacon) => void, signal?: Cancellable) {
      return subs.add(account, set, listener, signal)
    },
    async close() {
      link?.close()
      subs.clear()
    },
  }
}
