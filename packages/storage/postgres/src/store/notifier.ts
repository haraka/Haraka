import type { AccountId, Cancellable, MailboxId } from 'haraka/core'
import {
  beaconMatches,
  type ChangeBeacon,
  type ChangeType,
  type MailboxSet,
  type Notifier,
  resyncBeacon,
} from 'haraka-suite/store'
import pg from 'pg'
import { ignore } from './sql.ts'

export interface PostgresNotifierOptions {
  readonly connectionString?: string
  /** Client settings for both the LISTEN connection and the publishing pool. */
  readonly client?: pg.ClientConfig
  readonly channel?: string
  /** First reconnect delay, doubled per failure up to 32 times this. */
  readonly reconnectMs?: number
}

interface Subscriber {
  readonly account: AccountId
  readonly set: MailboxSet
  readonly listener: (beacon: ChangeBeacon) => void
}

interface Payload {
  readonly a: AccountId
  readonly m: MailboxId | null
  readonly s: string
  readonly t: readonly ChangeType[]
}

/**
 * The beacon a NOTIFY carries; null for anything else. Any session with database access can NOTIFY the channel, and
 * the payload is parsed inside pg's socket handler, where a throw ends the process.
 */
function beaconOf(payload: string | undefined): ChangeBeacon | null {
  let p: Partial<Payload> | null
  try {
    p = JSON.parse(payload ?? '')
  } catch {
    return null
  }
  if (
    typeof p?.a !== 'string' ||
    (p.m !== null && typeof p.m !== 'string') ||
    typeof p.s !== 'string' ||
    !/^\d+$/.test(p.s) ||
    !Array.isArray(p.t)
  )
    return null
  return { account: p.a, mailbox: p.m, modseq: BigInt(p.s), types: p.t }
}

/**
 * Beacons over LISTEN/NOTIFY, one channel for every account. Publishing is `pg_notify` on a small pool; one dedicated
 * connection, opened by the first subscribe, LISTENs and fans out with `beaconMatches`. NOTIFYs sent while that
 * connection is not listening are lost, so each time it starts listening (first connect and every reconnect) each
 * subscriber gets one `resyncBeacon` (`types: []`) and must pull `changesSince` from its own last MODSEQ. Delivery is therefore at-least-once from the subscriber's view.
 */
export function createPostgresNotifier(opts: PostgresNotifierOptions = {}): Notifier {
  const channel = opts.channel ?? 'haraka_store'
  const config: pg.ClientConfig = {
    ...opts.client,
    connectionString: opts.connectionString ?? opts.client?.connectionString,
  }
  const base = opts.reconnectMs ?? 100
  const pool = new pg.Pool({ ...config, max: 2 })
  // an idle publishing client whose server went away emits 'error'; the next publish reconnects
  pool.on('error', ignore)
  const subs = new Set<Subscriber>()
  let listener: pg.Client | null = null
  let connecting: Promise<void> | null = null
  let failures = 0
  let timer: NodeJS.Timeout | undefined
  let closed = false

  const deliver = (beacon: ChangeBeacon) => {
    for (const sub of subs) if (sub.account === beacon.account && beaconMatches(sub.set, beacon)) sub.listener(beacon)
  }

  const onNotification = (msg: pg.Notification) => {
    const beacon = beaconOf(msg.payload)
    if (beacon) deliver(beacon)
  }

  const lost = (client: pg.Client) => {
    if (listener !== client) return
    listener = null
    client.end().catch(ignore)
    schedule()
  }

  const schedule = () => {
    if (closed) return
    timer = setTimeout(
      () => {
        timer = undefined
        connect()
      },
      base * 2 ** Math.min(failures, 5),
    )
  }

  const listen = async () => {
    const client = new pg.Client({ ...config, application_name: config.application_name ?? 'haraka-notifier' })
    client.on('error', () => lost(client))
    client.on('end', () => lost(client))
    try {
      await client.connect()
      await client.query(`LISTEN ${pg.escapeIdentifier(channel)}`)
    } catch {
      failures++
      await client.end().catch(ignore)
      connecting = null
      schedule()
      return
    }
    client.on('notification', onNotification)
    failures = 0
    listener = client
    connecting = null
    if (closed) return stop()
    for (const sub of [...subs]) sub.listener(resyncBeacon(sub.account))
  }

  const connect = () => {
    connecting ??= listen()
  }

  const stop = async () => {
    clearTimeout(timer)
    timer = undefined
    const client = listener
    listener = null
    await client?.end()
  }

  return {
    name: 'postgres',
    async publish(beacon) {
      if (closed) return
      const payload: Payload = { a: beacon.account, m: beacon.mailbox, s: `${beacon.modseq}`, t: beacon.types }
      await pool.query('SELECT pg_notify($1, $2)', [channel, JSON.stringify(payload)])
    },
    subscribe(account: AccountId, set: MailboxSet, fn: (b: ChangeBeacon) => void, signal?: Cancellable) {
      const sub: Subscriber = { account, set, listener: fn }
      const off = () => {
        subs.delete(sub)
        signal?.removeEventListener('abort', off)
      }
      if (signal?.aborted) return off
      subs.add(sub)
      signal?.addEventListener('abort', off)
      if (!listener && !timer) connect()
      return off
    },
    async close() {
      if (closed) return
      closed = true
      subs.clear()
      await connecting
      await stop()
      await pool.end()
    },
  }
}
