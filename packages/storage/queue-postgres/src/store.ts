import { randomBytes, randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createFsBlobStore } from '@haraka/blob-fs'
import {
  type BlobId,
  type BounceCategory,
  type Cancellable,
  type Clock,
  createLogger,
  HarakaError,
  type Logger,
  type QueueId,
} from '@haraka/core'
import type { BlobStore } from '@haraka/core/blob'
import {
  type AttemptEnd,
  afterGroup,
  bounceDestination,
  checkBounceReason,
  type Destination,
  type EnqueueRequest,
  groupCursor,
  type Lease,
  makeAddress,
  type QueueErrorCode,
  type QueueFilter,
  type QueueGroup,
  type QueueGroupBy,
  type QueueGroupFilter,
  type QueueItem,
  type QueueRecipient,
  type QueueState,
  type QueueStats,
  type QueueStore,
  queuedDestination,
  queuedEvents,
  type SuspendTarget,
  suspendKey,
  suspendKeysOf,
  type TrafficClass,
  NONCE_BYTES,
  withPool,
  writeBodies,
  type BodyPart,
} from '@haraka/queue'
import pg from 'pg'
import { migrateQueueSchema, QUARANTINED, READY, SAFE_NAME, WAITING } from './schema.ts'

export interface PostgresQueueStoreOptions {
  /** `postgres://user:pass@host:port/db`; or give `pool.connectionString`. */
  readonly url?: string
  /** Passed to `pg.Pool` (`max`, timeouts, `ssl`); `types` and `options` are the store's. */
  readonly pool?: pg.PoolConfig
  /** The schema the tables live in (default `haraka_queue`): lower case, no quoting needed. */
  readonly schema?: string
  /** Holds the bodies in `bodies/` (@haraka/blob-fs) unless `blobs` is given. */
  readonly dir?: string
  /** Where bodies go; the store owns it and closes it. Never a blob store shared with the mail store (see the sweep). */
  readonly blobs?: BlobStore
  /**
   * Several hosts lease from this queue. Each must read every body, so the bodies must be shared too
   * (`sharedBodies`); a queue without them refuses to open.
   */
  readonly shared?: boolean
  /** The bodies are readable by every host: `blobs` is S3 (`@haraka/blob-s3`), or `dir` is a mount every host shares. */
  readonly sharedBodies?: boolean
  readonly clock?: Clock
  /** Lines about one item carry its `queue_id`; others carry the scope of the logger passed in (`worker:3`). */
  readonly log?: Logger
  /**
   * False (queue.ini `[main] fsync = false`): commits run `synchronous_commit = off` and bodies are not fsynced. A
   * database crash can lose mail already accepted. Default true.
   */
  readonly fsync?: boolean
  /** The terminal events of each attempt, after their outcome is durable. */
  readonly onAttemptEnd?: (item: QueueItem, end: AttemptEnd) => void
}

/** Rows one promotion or expiry pass changes in one transaction; a larger backlog continues on the next tick. */
const BATCH = 5000
/** `ready()` counts at most this many ready items per destination: the scheduler only needs to know there are some. */
const READY_COUNT_CAP = 10_000
/**
 * The longest the store sleeps without looking at the tables. Other processes and hosts change the next due time
 * without telling this one (writers send no NOTIFY), so the timer is also the slow poll.
 */
const MAX_SLEEP_MS = 30_000
/** A body blob without a row this old is an orphan of a crash between the blob commit and the row commit. */
const SWEEP_GRACE_MS = 3_600_000
const SWEEP_EVERY_MS = 6 * 3_600_000
/** Destination ids cached per process; rows are never deleted, so an entry never goes stale. */
const DEST_CACHE = 50_000
const SAFE_ID = /^[A-Za-z0-9.-]+$/
/** Serialization failures and deadlocks: the transaction did nothing and runs again. */
const RETRY = new Set(['40001', '40P01'])
const RETRIES = 5
const INT8 = 20

/** A server refusing a new connection for now: every slot taken (53300), or starting up or shutting down (57P03). */
const REFUSED = new Set(['53300', '57P03'])
/** How long a refused connection is asked for again before the call fails. */
const REFUSED_WAIT_MS = 30_000
const REFUSED_LOG_EVERY_MS = 60_000
/** How long after its last refusal a pool keeps the smaller cap it took then. */
const CROWDED_FOR_MS = 60_000

/**
 * A pool that waits while the server refuses connections. The pools of every process of every host add up, and above
 * `max_connections` the server refuses new ones until another process closes one. A busy process reuses its clients
 * and never closes one, so a refused pool halves its size for a while: each such process gives slots back, and a
 * process holding none gets one within a second or two. `query()` connects through `connect()`, so every statement
 * of the store waits here.
 */
class PatientPool extends pg.Pool {
  readonly #refused: (err: Error) => void
  readonly #waiting = new Set<() => void>()
  readonly #max: number
  #crowdedUntil = Number.NEGATIVE_INFINITY
  /** Clients with a server connection: pg-pool's `totalCount` also counts those still connecting. */
  readonly #connected = new Set<pg.Client>()

  constructor(config: pg.PoolConfig, refused: (err: Error) => void) {
    super(config)
    this.#refused = refused
    this.#max = this.options.max
    this.on('connect', (client) => this.#connected.add(client))
    this.on('remove', (client) => this.#connected.delete(client))
    // one waiter per released client, the longest waiting: each other one woken would ask the server for a
    // connection it refuses
    this.on('release', () => {
      const [longest] = this.#waiting
      longest?.()
    })
  }

  override connect(): Promise<pg.PoolClient>
  override connect(
    callback: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void,
  ): void
  override connect(
    callback?: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void,
  ): Promise<pg.PoolClient> | undefined {
    if (performance.now() >= this.#crowdedUntil) this.options.max = this.#max
    const connected = this.#patiently().then((client) => {
      // pg-pool sets `release` at each checkout; above the cap, the client closes instead of going idle
      const release = client.release
      client.release = (err) => {
        const close = err || this.#connected.size > this.options.max
        // 'remove' comes only once the connection has ended: the next release must not count this client
        if (close) this.#connected.delete(client)
        release.call(client, close)
      }
      return client
    })
    if (!callback) return connected
    connected.then(
      (client) => callback(undefined, client, (release) => client.release(release as Error | undefined)),
      (err: Error) => callback(err, undefined, ignore),
    )
    return undefined
  }

  async #patiently(): Promise<pg.PoolClient> {
    const deadline = performance.now() + REFUSED_WAIT_MS
    for (let wait = 10; ; wait = Math.min(wait * 2, 1000)) {
      try {
        return await super.connect()
      } catch (err) {
        if (!REFUSED.has(String((err as { code?: unknown }).code)) || performance.now() + wait > deadline) throw err
        this.#refused(err as Error)
        // pg-pool queues callers of a pool at its max: they wait for a client this pool releases. Half of the clients
        // still connecting would be a cap they fill, and the pool would keep every slot it has.
        this.options.max = Math.min(this.options.max, Math.max(1, Math.floor(this.#connected.size / 2)))
        this.#crowdedUntil = performance.now() + CROWDED_FOR_MS
        this.#trim()
        // A client this pool releases holds a slot the server already gave: ask again at once. Callers that check
        // out back to back (the outbound pollers) take a released client before any timer runs, so a caller
        // retrying only on its timer asks the server, is refused, and never gets one.
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer)
            this.#waiting.delete(wake)
            resolve()
          }
          const timer = setTimeout(wake, wait * (0.5 + Math.random()))
          this.#waiting.add(wake)
        })
      }
    }
  }

  /** Closes idle clients above the cap: one released before the cap is reused last, and keeps its slot until then. */
  #trim(): void {
    for (let n = Math.min(this.idleCount, this.#connected.size - this.options.max); n > 0; n--)
      super.connect().then((client) => {
        this.#connected.delete(client)
        client.release(true)
      }, ignore)
  }
}

const queueError = (code: QueueErrorCode, message: string, cause?: unknown, temporary = false) =>
  new HarakaError<QueueErrorCode>(code, message, { cause, temporary })
const io = (err: unknown) =>
  err instanceof HarakaError && String(err.code).startsWith('QUEUE_')
    ? err
    : queueError('QUEUE_IO', `queue: ${(err as Error).message}`, err, true)
const ignore = () => {}
const systemClock: Clock = { now: () => Date.now(), monotonic: () => performance.now() }
const pendingRcpt = (r: QueueRecipient) => r.status === 'pending' || r.status === 'deferred'
const leaseOrder = (a: QueueItem, b: QueueItem) =>
  b.priority - a.priority || a.queuedAt - b.queuedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** Times are epoch ms in int8 columns; they fit a double. */
const types: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: string) =>
    oid === INT8 ? Number : pg.types.getTypeParser(oid, format as 'text')) as pg.CustomTypesConfig['getTypeParser'],
}

const KEY_FIELDS = new Set(['class', 'domain', 'transport', 'relay'])

/**
 * The destination's identity, which picks its `dests` row (the same key as @haraka/queue-sqlite's). Any field beyond
 * the four of today (an operator's bounce, an egress pool) is part of it too, so a new field splits queues without a change
 * here; `dests.data` keeps the whole destination.
 */
export function destKey(d: Destination): string {
  const base = `${d.class}|${d.domain.toLowerCase()}|${d.transport}|${d.relay ? `${d.relay.host}:${d.relay.port}` : ''}`
  const extra = Object.entries(d)
    .filter(([k, v]) => !KEY_FIELDS.has(k) && v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
  return extra.length ? `${base}|${JSON.stringify(extra)}` : base
}

const HOST = os.hostname()
/**
 * `host/pid@process start`: at open, a lease whose holder process on this host is gone is taken back before it
 * expires. Holders on other hosts cannot be checked from here; their leases end at expiry.
 */
const HOLDER = `${HOST}/${process.pid}@${Math.round(performance.timeOrigin)}`

function holderGone(holder: string): boolean {
  const [pidText, origin] = holder.slice(HOST.length + 1).split('@')
  const pid = Number(pidText)
  // the same pid with another start time is an earlier run of this process (a container restarts as pid 1)
  if (pid === process.pid) return holder !== HOLDER && origin !== undefined
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'EPERM'
  }
}

interface PlainAddress {
  readonly address: string
  readonly user: string | null
  readonly host: string | null
  readonly original: string
}

const plain = (a: PlainAddress): PlainAddress => ({
  address: a.address,
  user: a.user,
  host: a.host,
  original: a.original,
})

/** The parts of an item that are not columns, as stored in `items.data`. */
type ItemData = Omit<
  QueueItem,
  'id' | 'tenant' | 'destination' | 'size' | 'queuedAt' | 'nextAttemptAt' | 'attempts' | 'priority'
>

function encodeData(item: ItemData): string {
  return JSON.stringify({
    ...item,
    mailFrom: plain(item.mailFrom),
    rcpts: item.rcpts.map((r) => ({ ...r, address: plain(r.address) })),
  })
}

interface ItemRow {
  id: string
  state: number
  next_at: number
  priority: number
  queued_at: number
  attempts: number
  tenant: string | null
  size: number
  body: string
  data: string
  dest: string
  dest_id: number
  token?: string | null
}

const ITEM_COLUMNS =
  'i.id, i.state, i.next_at, i.priority, i.queued_at, i.attempts, i.tenant, i.size, i.body, i.data, i.dest_id, d.data AS dest'

function decodeItem(row: ItemRow): QueueItem {
  const data = JSON.parse(row.data) as ItemData & { mailFrom: PlainAddress; rcpts: { address: PlainAddress }[] }
  return {
    ...data,
    id: row.id as QueueId,
    tenant: row.tenant as QueueItem['tenant'],
    destination: JSON.parse(row.dest) as Destination,
    mailFrom: makeAddress(data.mailFrom),
    rcpts: (data.rcpts as unknown as (QueueRecipient & { address: PlainAddress })[]).map((r) => ({
      ...r,
      address: makeAddress(r.address),
    })),
    size: row.size,
    queuedAt: row.queued_at,
    nextAttemptAt: row.next_at,
    attempts: row.attempts,
    priority: row.priority,
  }
}

const dataOf = (item: QueueItem): ItemData => {
  const { id: _i, tenant: _t, destination: _d, size: _s, queuedAt: _q, nextAttemptAt: _n, attempts: _a, ...rest } = item
  const { priority: _p, ...data } = rest
  return data
}

const LEASED = 'EXISTS (SELECT 1 FROM leases l WHERE l.item_id = i.id)'

/** A group's key over `items i JOIN dests d`. */
const GROUP_SQL: Readonly<Record<QueueGroupBy, string>> = {
  domain: 'lower(d.domain)',
  tenant: 'i.tenant',
  campaign: 'd.campaign',
  pool: 'd.pool',
}

/** The SQL condition and parameters of a QueueFilter over `items i JOIN dests d`, numbered from `$<first>`. */
function filterSql(
  f: QueueFilter,
  now: number,
  destIds: readonly number[],
  first = 1,
): { where: string; params: unknown[] } {
  const parts: string[] = []
  const params: unknown[] = []
  const p = (v: unknown) => {
    params.push(v)
    return `$${first + params.length - 1}`
  }
  if (f.class !== undefined) parts.push(`d.class = ${p(f.class)}`)
  // a domain is matched by its `dests` ids, looked up first: with `i.dest_id = <one id>` the planner walks `items_dest`
  // in age order; given the domain (or a subquery) it walked the whole age index (80-120 ms at a million items)
  if (f.domain !== undefined || f.campaign !== undefined || f.pool !== undefined)
    parts.push(destIds.length === 1 ? `i.dest_id = ${p(destIds[0])}` : `i.dest_id = ANY(${p(destIds)}::bigint[])`)
  if (f.tenant !== undefined) parts.push(`i.tenant = ${p(f.tenant)}`)
  if (f.from !== undefined)
    parts.push(`position(${p(f.from.toLowerCase())} in lower(i.data::json -> 'mailFrom' ->> 'address')) > 0`)
  if (f.rcpt !== undefined)
    parts.push(
      `EXISTS (SELECT 1 FROM json_array_elements(i.data::json -> 'rcpts') r
        WHERE position(${p(f.rcpt.toLowerCase())} in lower(r -> 'address' ->> 'address')) > 0)`,
    )
  if (f.state !== undefined) {
    const at = f.state === 'ready' || f.state === 'deferred' ? p(now) : ''
    const states: Record<QueueState, string> = {
      ready: `((i.state = ${READY} AND NOT ${LEASED}) OR (i.state = ${WAITING} AND i.next_at <= ${at}))`,
      deferred: `(i.state = ${WAITING} AND i.next_at > ${at})`,
      leased: LEASED,
      quarantined: `i.state = ${QUARANTINED}`,
    }
    parts.push(states[f.state])
  }
  if (f.olderThan !== undefined) parts.push(`i.queued_at < ${p(f.olderThan)}`)
  if (f.category !== undefined)
    parts.push(
      `EXISTS (SELECT 1 FROM json_array_elements(i.data::json -> 'rcpts') r
        WHERE r ->> 'status' = 'deferred' AND r ->> 'category' = ${p(f.category)})`,
    )
  return { where: parts.length ? parts.join(' AND ') : 'true', params }
}

/** The latest end of the suspensions in `rows` that hold now: null for one until resumed, undefined for none. */
function latestUntil(rows: readonly ({ until: number | null } | undefined)[], now: number): number | null | undefined {
  let latest: number | undefined
  for (const r of rows) {
    if (r === undefined || (r.until !== null && r.until <= now)) continue
    if (r.until === null) return null
    latest = Math.max(latest ?? r.until, r.until)
  }
  return latest
}

/** What a write transaction leaves to do once it is committed. */
interface After {
  readonly events: { item: QueueItem; end: AttemptEnd }[]
  /** The bodies of the items the transaction deleted. */
  readonly bodies: Set<string>
  readonly announce: Set<number>
}

const after = (): After => ({ events: [], bodies: new Set(), announce: new Set() })

type Tx = pg.PoolClient

/**
 * Sorted 52-bit prefixes of the body ids the tables reference, for the sweep's synchronous `referenced` check: 8 bytes
 * per body instead of a Set of strings. A prefix collision keeps an orphan, never deletes a live body.
 */
function prefixSet(ids: readonly string[]): (id: string) => boolean {
  const key = (id: string) => Number.parseInt(id.slice(0, 13), 16)
  const keys = Float64Array.from(ids, key).sort()
  return (id) => {
    const k = key(id)
    let lo = 0
    let hi = keys.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const v = keys[mid] as number
      if (v === k) return true
      if (v < k) lo = mid + 1
      else hi = mid - 1
    }
    return false
  }
}

/**
 * The Postgres queue store: the queue entries in tables that every process of every host opens, the bodies in a blob
 * store. Nothing per item is held in memory. A claim is one statement that locks the destination's first ready rows
 * with `FOR UPDATE SKIP LOCKED` and inserts their `leases` rows, so processes share every destination without
 * partitioning and never wait on each other's claims. Wake-ups: the store's own changes announce at once; changes by
 * other processes are found by a timer on the next due time that also polls, by the scheduler's `ready()` poll, and by
 * `hint()`, which a change-feed plugin can call. The package README has the schema and its limits.
 */
export class PostgresQueueStore implements QueueStore {
  readonly name = 'postgres'
  /** Resolves once the schema is ready; every method waits for it. */
  readonly opened: Promise<void>
  readonly schema: string
  readonly #pool: pg.Pool
  readonly #clock: Clock
  readonly #log: Logger
  readonly #fsync: boolean
  readonly #onAttemptEnd: ((item: QueueItem, end: AttemptEnd) => void) | undefined
  readonly #listeners = new Set<(destination: Destination) => void>()
  readonly #inflight = new Set<Promise<unknown>>()
  readonly #sweepAbort = new AbortController()
  readonly #dests = new Map<string, number>()
  #blobs: BlobStore | undefined
  #timer: NodeJS.Timeout | undefined
  #timerAt = Number.POSITIVE_INFINITY
  #waking: Promise<void> | undefined
  #wakeAgain = false
  #sweep: Promise<void> | undefined
  #closed = false

  constructor(options: PostgresQueueStoreOptions) {
    this.schema = options.schema ?? 'haraka_queue'
    if (!SAFE_NAME.test(this.schema)) throw queueError('QUEUE_IO', `queue schema name ${this.schema} is not [a-z_0-9]`)
    // a body only one host can read strands its item when another host leases it: that host can never deliver it
    if (options.shared && !options.sharedBodies)
      throw queueError(
        'QUEUE_IO',
        'a queue several hosts share needs bodies every host can read: S3 (queue.ini [bodies] store = s3, any ' +
          'S3-compatible endpoint), or a directory every host mounts, such as NFS or EFS ([bodies] shared = true)',
      )
    this.#clock = options.clock ?? systemClock
    this.#log = (options.log ?? createLogger({ sinks: [] }, { scope: 'boot' })).child({ origin: 'queue' })
    this.#fsync = options.fsync ?? true
    this.#onAttemptEnd = options.onAttemptEnd
    const settings = this.#fsync ? '' : ' -c synchronous_commit=off'
    let warned = Number.NEGATIVE_INFINITY
    this.#pool = new PatientPool(
      {
        max: 10,
        ...options.pool,
        connectionString: options.url ?? options.pool?.connectionString,
        types,
        options: `-c search_path=${this.schema}${settings}`,
      },
      (err) => {
        if (performance.now() - warned < REFUSED_LOG_EVERY_MS) return
        warned = performance.now()
        this.#log.warn(
          `postgres refused a connection, waiting for one: ${err.message}. The [postgres] pool of every process ` +
            'of every host must add up to less than max_connections',
        )
      },
    )
    // an idle client whose server went away emits 'error'; the next checkout reconnects and the caller sees its error
    this.#pool.on('error', ignore)
    this.opened = this.#open(options.dir, options.blobs)
    // Callers see an open failure on their first call; this keeps it from also being an unhandled rejection.
    this.opened.catch(ignore)
  }

  async #open(dir: string | undefined, blobs: BlobStore | undefined): Promise<void> {
    try {
      const client = await this.#pool.connect()
      try {
        await migrateQueueSchema(client, this.schema)
      } finally {
        client.release()
      }
      if (!blobs && dir === undefined) throw new Error('queue-postgres needs `dir` or `blobs` for the bodies')
      if (!blobs) await fsp.mkdir(dir as string, { recursive: true })
      this.#blobs = blobs ?? (await createFsBlobStore({ dir: path.join(dir as string, 'bodies'), fsync: this.#fsync }))
    } catch (err) {
      throw err instanceof Error && /newer than/.test(err.message)
        ? queueError('QUEUE_CORRUPT', err.message, err)
        : io(err)
    }
    if (this.#closed) return
    const reclaimed = await this.#reclaim()
    const counts = (
      await this.#pool.query<Record<string, number>>(
        `SELECT count(*) FILTER (WHERE state = ${READY}) AS ready, count(*) FILTER (WHERE state = ${WAITING}) AS waiting,
         (SELECT count(*) FROM leases) AS leased, count(*) FILTER (WHERE state = ${QUARANTINED}) AS quarantined
       FROM items`,
      )
    ).rows[0] as Record<string, number>
    this.#log.info(`opened postgres schema ${this.schema}`, {
      ready: counts.ready,
      waiting: counts.waiting,
      leased: counts.leased,
      quarantined: counts.quarantined,
      ...(reclaimed ? { reclaimed } : {}),
    })
    this.#sweep = this.#maybeSweep()
    await this.#wake()
  }

  /** Leases of processes on this host that are gone expire now: their attempts ended without them. */
  async #reclaim(): Promise<number> {
    let n = 0
    const { rows } = await this.#pool.query<{ holder: string }>(
      'SELECT DISTINCT holder FROM leases WHERE starts_with(holder, $1)',
      [`${HOST}/`],
    )
    for (const { holder } of rows) {
      if (holderGone(holder))
        n += (await this.#pool.query('UPDATE leases SET expires_at = 0 WHERE holder = $1', [holder])).rowCount ?? 0
    }
    return n
  }

  /**
   * Removes orphaned body blobs, at most once per SWEEP_EVERY_MS over all processes and hosts: the `meta` row is the
   * claim, so two processes never sweep one blob store together.
   */
  async #maybeSweep(): Promise<void> {
    const now = this.#clock.now()
    try {
      const claimed = await this.#pool.query(
        `INSERT INTO meta (key, value) VALUES ('sweep', $1) ON CONFLICT (key) DO UPDATE SET value = $1
         WHERE meta.value < $2`,
        [now, now - SWEEP_EVERY_MS],
      )
      if (!claimed.rowCount) return
      await this.#dropBodies(null)
      const ids = (await this.#pool.query<{ id: string }>('SELECT id FROM bodies')).rows.map((r) => r.id)
      const { removed, bytes } = await (this.#blobs as BlobStore).sweep(
        prefixSet(ids),
        { graceMs: SWEEP_GRACE_MS },
        this.#sweepAbort.signal,
      )
      if (removed) this.#log.info('removed orphaned bodies', { removed, bytes })
    } catch (err) {
      if (!this.#sweepAbort.signal.aborted) this.#log.error('body sweep failed', err as Error)
    }
  }

  /** A Read Committed transaction, run again after a serialization failure or deadlock. */
  async #tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const client = await this.#pool.connect()
      let broken: Error | undefined
      try {
        await client.query('BEGIN')
        const out = await fn(client)
        await client.query('COMMIT')
        return out
      } catch (err) {
        await client.query('ROLLBACK').catch((e: Error) => {
          broken = e
        })
        if (attempt >= RETRIES || !RETRY.has(String((err as { code?: unknown }).code))) throw err
        await new Promise((r) => setTimeout(r, Math.random() * 5 * 2 ** attempt))
      } finally {
        client.release(broken)
      }
    }
  }

  /** Runs `fn` as a tracked call, so close() waits for it. */
  async #call<T>(signal: Cancellable | undefined, fn: () => Promise<T>): Promise<T> {
    await this.opened
    signal?.throwIfAborted()
    if (this.#closed) throw queueError('QUEUE_IO', 'queue store is closed', undefined, true)
    const p = fn()
    this.#inflight.add(p)
    try {
      return await p
    } catch (err) {
      // Postgres and blob store errors become QUEUE_IO; an abort stays the caller's reason
      if (signal?.aborted && err === signal.reason) throw err
      throw io(err)
    } finally {
      this.#inflight.delete(p)
    }
  }

  async #destIdsOf(f: QueueFilter): Promise<number[]> {
    if (f.domain === undefined && f.campaign === undefined && f.pool === undefined) return []
    const { rows } = await this.#pool.query<{ id: number }>(
      `SELECT id FROM dests WHERE ($1::text IS NULL OR domain = $1) AND ($2::text IS NULL OR campaign = $2)
         AND ($3::text IS NULL OR pool = $3)`,
      [f.domain?.toLowerCase() ?? null, f.campaign ?? null, f.pool ?? null],
    )
    return rows.map((r) => r.id)
  }

  /** The campaign and pool suspensions that hold one of `dests` now, by key (the dests with neither need no query). */
  async #groupHolds(dests: readonly Destination[], now: number): Promise<Map<string, { until: number | null }>> {
    const keys = [...new Set(dests.flatMap((d) => suspendKeysOf(d).slice(1)))]
    if (keys.length === 0) return new Map()
    const { rows } = await this.#pool.query<{ key: string; until: number | null }>(
      'SELECT key, until FROM suspended_groups WHERE key = ANY($1::text[]) AND (until IS NULL OR until > $2)',
      [keys, now],
    )
    return new Map(rows.map((r) => [r.key, r]))
  }

  #itemLog(item: QueueItem): Logger {
    return this.#log.child({ queue_id: item.id, trace_id: item.traceId })
  }

  #emit(item: QueueItem, end: AttemptEnd): void {
    if (!this.#onAttemptEnd) return
    try {
      this.#onAttemptEnd(item, end)
    } catch (err) {
      this.#itemLog(item).error('onAttemptEnd listener failed', err as Error)
    }
  }

  /**
   * Deletes the rows, then the blobs, of the bodies of `ids` (null: of all) that no item uses. Without a count to
   * update, the items of one `enqueueMany` body end without waiting on each other's row lock. It runs after the
   * commit that deleted the items, so of two transactions deleting a body's last items, the later sees both gone.
   * Items are inserted only with their body row, and Read Committed sees an item whose delete is uncommitted, so a
   * body in use is never taken. A row left by a crash before this runs goes at the next sweep.
   */
  async #dropBodies(ids: readonly string[] | null): Promise<void> {
    if (ids?.length === 0) return
    let gone: string[]
    try {
      const { rows } = await this.#pool.query<{ id: string }>(
        `DELETE FROM bodies b WHERE ${ids ? 'b.id = ANY($1::text[]) AND ' : ''}
           NOT EXISTS (SELECT 1 FROM items i WHERE i.body = b.id) RETURNING b.id`,
        ids ? [ids] : [],
      )
      gone = rows.map((r) => r.id)
    } catch (err) {
      this.#log.warn(`cannot drop unused bodies: ${(err as Error).message}`)
      return
    }
    for (const id of gone) {
      // a failed delete leaves an orphan for the sweep
      await (this.#blobs as BlobStore).delete(id as BlobId).catch((err: unknown) => {
        this.#log.warn(`cannot delete body ${id}: ${(err as Error).message}`)
      })
    }
  }

  /** After a commit: unused bodies deleted, events fired and destinations announced. */
  async #settle(a: After): Promise<void> {
    await this.#dropBodies([...a.bodies])
    for (const { item, end } of a.events) this.#emit(item, end)
    await this.#announce(a.announce)
  }

  /**
   * onReady for each destination with unleased ready items that is not suspended. It runs after a commit, so it never
   * throws: a caller told that its committed call failed would do it again (an enqueue twice), and a lost wake-up
   * costs only latency until the timer or the scheduler's poll.
   */
  async #announce(destIds: Iterable<number>): Promise<void> {
    const ids = [...destIds]
    if (this.#closed || this.#listeners.size === 0 || ids.length === 0) return
    try {
      const { rows } = await this.#pool.query<{ data: string }>(
        `SELECT d.data FROM dests d WHERE d.id = ANY($1::bigint[])
           AND NOT EXISTS (SELECT 1 FROM suspended s WHERE s.class = d.class AND s.domain = d.domain
             AND (s.until IS NULL OR s.until > $2))
           AND EXISTS (SELECT 1 FROM items i WHERE i.dest_id = d.id AND i.state = ${READY} AND NOT ${LEASED})`,
        [ids, this.#clock.now()],
      )
      const dests = rows.map((r) => JSON.parse(r.data) as Destination)
      const holds = await this.#groupHolds(dests, this.#clock.now())
      for (const d of dests) if (!suspendKeysOf(d).some((k) => holds.has(k))) this.#fire(d)
    } catch (err) {
      this.#log.error('wake-up failed', err as Error)
    }
  }

  #fire(d: Destination): void {
    for (const listener of this.#listeners) {
      try {
        listener(d)
      } catch (err) {
        this.#log.error('onReady listener failed', err as Error)
      }
    }
  }

  /** The `deferred` event of an attempt that ended without its holder: expiry, crash, removal, quarantine. */
  #lostAttempt(item: QueueItem, attempt: number, why: string, a: After): void {
    const rcpts = item.rcpts.filter(pendingRcpt).map((r) => ({ ...r, status: 'deferred' as const }))
    this.#itemLog(item).warn(`attempt ${attempt} lost: ${why}`)
    a.events.push({ item, end: { event: 'deferred', attempt, info: { delayMs: 0, error: why, rcpts } } })
  }

  /**
   * Expired leases end, each item with one `deferred` for the lost attempt. The item row is locked before its lease
   * row, the order every writer keeps. The item keeps its `next_at` (it is ready either way), so the update is HOT.
   * True when more are left.
   */
  async #expire(tx: Tx, now: number, a: After): Promise<boolean> {
    const { rows: expired } = await tx.query<{ item_id: string }>(
      `SELECT l.item_id FROM leases l JOIN items i ON i.id = l.item_id WHERE l.expires_at <= $1
       ORDER BY l.expires_at LIMIT ${BATCH} FOR UPDATE OF i SKIP LOCKED`,
      [now],
    )
    if (expired.length === 0) return false
    const { rows } = await tx.query<ItemRow>(
      `WITH gone AS (DELETE FROM leases WHERE item_id = ANY($1::text[]) AND expires_at <= $2 RETURNING item_id)
       UPDATE items i SET attempts = i.attempts + 1 FROM gone, dests d
       WHERE i.id = gone.item_id AND d.id = i.dest_id RETURNING ${ITEM_COLUMNS}`,
      [expired.map((r) => r.item_id), now],
    )
    for (const row of rows) {
      const item = decodeItem(row)
      this.#lostAttempt(item, item.attempts, 'lease expired', a)
      a.announce.add(row.dest_id)
    }
    return expired.length === BATCH
  }

  /** Waiting items now due become ready, of one destination or of all. True when more are left. */
  async #promote(tx: Tx, now: number, a: After, destId?: number): Promise<boolean> {
    const { rows } = await tx.query<{ dest_id: number }>(
      `UPDATE items SET state = ${READY} WHERE id IN (SELECT id FROM items
         WHERE ${destId === undefined ? '' : 'dest_id = $2 AND '}state = ${WAITING} AND next_at <= $1
         ORDER BY ${destId === undefined ? '' : 'dest_id, '}next_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
       RETURNING dest_id`,
      destId === undefined ? [now] : [now, destId],
    )
    for (const r of rows) a.announce.add(r.dest_id)
    return rows.length === BATCH
  }

  /** Expiry, promotion and ended suspensions due now; true when a batch limit left work for the next tick. */
  async #due(now: number, a: After): Promise<boolean> {
    return this.#tx(async (tx) => {
      const more = await this.#expire(tx, now, a)
      const { rows } = await tx.query<{ id: number }>(
        `WITH ended AS (DELETE FROM suspended WHERE until IS NOT NULL AND until <= $1 RETURNING class, domain)
         SELECT d.id FROM dests d JOIN ended e ON e.class = d.class AND e.domain = d.domain`,
        [now],
      )
      for (const r of rows) a.announce.add(r.id)
      const groups = await tx.query<{ id: number }>(
        `WITH ended AS (DELETE FROM suspended_groups WHERE until IS NOT NULL AND until <= $1 RETURNING campaign, pool)
         SELECT d.id FROM dests d JOIN ended e ON e.campaign = d.campaign OR e.pool = d.pool`,
        [now],
      )
      for (const r of groups.rows) a.announce.add(r.id)
      return (await this.#promote(tx, now, a)) || more
    })
  }

  #armAt(at: number): void {
    if (this.#closed) return
    const when = Math.min(at, this.#clock.now() + MAX_SLEEP_MS)
    if (when >= this.#timerAt) return
    clearTimeout(this.#timer)
    this.#timerAt = when
    this.#timer = setTimeout(() => void this.#wake(), Math.max(0, when - this.#clock.now()))
    this.#timer.unref()
  }

  /** The earliest due time in the tables (any process's items): next promotion, lease expiry or suspension end. */
  async #nextDue(): Promise<number> {
    const { rows } = await this.#pool.query<{ at: number | null }>(
      `SELECT least((SELECT min(next_at) FROM items WHERE state = ${WAITING}), (SELECT min(expires_at) FROM leases),
         (SELECT min(until) FROM suspended), (SELECT min(until) FROM suspended_groups)) AS at`,
    )
    return rows[0]?.at ?? Number.POSITIVE_INFINITY
  }

  /**
   * The timer: what is due now, then the timer is armed for the next due time, MAX_SLEEP_MS at most. Every process
   * arms one; the first to wake claims the work (SKIP LOCKED) and announces it to its own scheduler, and the others
   * find nothing left. A wake while one runs runs once more after it.
   */
  #wake(): Promise<void> {
    if (this.#waking) {
      this.#wakeAgain = true
      return this.#waking
    }
    clearTimeout(this.#timer)
    this.#timerAt = Number.POSITIVE_INFINITY
    if (this.#closed) return Promise.resolve()
    const run = async () => {
      const a = after()
      try {
        const more = await this.#due(this.#clock.now(), a)
        this.#armAt(more ? this.#clock.now() : await this.#nextDue())
      } catch (err) {
        this.#log.error('queue wake failed', err as Error)
        this.#armAt(this.#clock.now() + 1000)
      }
      await this.#settle(a).catch((err: unknown) => this.#log.error('queue wake failed', err as Error))
    }
    const p = run().finally(() => {
      this.#waking = undefined
      if (this.#wakeAgain) {
        this.#wakeAgain = false
        void this.#wake()
      }
    })
    this.#waking = p
    this.#inflight.add(p)
    void p.finally(() => this.#inflight.delete(p))
    return p
  }

  /** The destination's id, from the cache or the table; undefined when it never had an item. */
  async #destId(tx: Tx | pg.Pool, d: Destination, create: boolean): Promise<number | undefined> {
    const key = destKey(d)
    const cached = this.#dests.get(key)
    if (cached !== undefined) return cached
    const found = create
      ? await tx.query<{ id: number }>(
          `WITH made AS (INSERT INTO dests (key, class, domain, campaign, pool, data) VALUES ($1, $2, $3, $5, $6, $4)
             ON CONFLICT (key) DO NOTHING RETURNING id)
           SELECT id FROM made UNION ALL SELECT id FROM dests WHERE key = $1`,
          [key, d.class, d.domain.toLowerCase(), JSON.stringify(d), d.campaign ?? null, d.pool ?? null],
        )
      : await tx.query<{ id: number }>('SELECT id FROM dests WHERE key = $1', [key])
    // a key another transaction inserted while this statement ran is invisible to its snapshot: read it again
    const id =
      found.rows[0]?.id ?? (await tx.query<{ id: number }>('SELECT id FROM dests WHERE key = $1', [key])).rows[0]?.id
    // a row made in a transaction that rolls back is not cached: the cache holds only committed rows' ids
    if (id !== undefined && !create) this.#remember(key, id)
    return id
  }

  #remember(key: string, id: number): void {
    if (this.#dests.size >= DEST_CACHE) this.#dests.delete(this.#dests.keys().next().value as string)
    this.#dests.set(key, id)
  }

  // ---------------------------------------------------------------------------------------------- QueueStore

  async enqueue(req: EnqueueRequest, signal?: Cancellable): Promise<readonly QueueItem[]> {
    return (await this.enqueueMany([req], signal))[0] as readonly QueueItem[]
  }

  enqueueMany(reqs: readonly EnqueueRequest[], signal?: Cancellable): Promise<readonly (readonly QueueItem[])[]> {
    return this.#call(signal, async () => {
      const split = reqs.map((req, n) => {
        const groups = new Map<string, { destination: Destination; rcpts: QueueRecipient[] }>()
        for (const r of req.rcpts) {
          const destination = queuedDestination({ ...r.destination, domain: r.destination.domain.toLowerCase() }, req)
          const k = destKey(destination)
          const g = groups.get(k) ?? { destination, rcpts: [] }
          groups.set(k, g)
          g.rcpts.push({ address: r.address, params: r.params, status: 'pending', attempts: 0 })
        }
        return { req, groups, n }
      })
      const todo = split.filter((x) => x.groups.size > 0)
      for (const x of split) if (x.groups.size === 0) await x.req.body.cancel()
      if (todo.length === 0) return reqs.map(() => [])
      const queued = todo.map((x) => queuedEvents(x.req.body))
      const body = await writeBodies(
        this.#blobs as BlobStore,
        queued.map((q) => q.body),
        signal,
      )
      const now = this.#clock.now()
      const made = new Map<string, number>()
      let out: QueueItem[][] = []
      const ready: number[] = []
      const waiting: number[] = []
      try {
        signal?.throwIfAborted()
        out = await this.#tx(async (tx) => {
          const items: QueueItem[][] = reqs.map(() => [])
          const rows: { item: QueueItem; destId: number; state: number; at: number }[] = []
          ready.length = 0
          waiting.length = 0
          await tx.query('INSERT INTO bodies (id, refs) VALUES ($1, $2)', [
            body.id,
            todo.reduce((n, x) => n + x.groups.size, 0),
          ])
          const wanted = todo.map(({ req, groups }) => {
            const batch = randomUUID().toUpperCase()
            const txn = req.origin.txn && SAFE_ID.test(req.origin.txn) ? req.origin.txn : null
            return { batch, ids: [...groups.keys()].map((_, k) => (txn ? `${txn}.${k + 1}` : `${batch}.${k + 1}`)) }
          })
          const asked = todo.flatMap((x, r) => (x.req.origin.txn ? (wanted[r]?.ids ?? []) : []))
          const taken = asked.length
            ? new Set(
                (await tx.query<{ id: string }>('SELECT id FROM items WHERE id = ANY($1::text[])', [asked])).rows.map(
                  (r) => r.id,
                ),
              )
            : new Set<string>()
          for (const [r, { req, groups, n }] of todo.entries()) {
            const part = body.parts[r] as BodyPart
            const { batch, ids } = wanted[r] as { batch: string; ids: string[] }
            // a held item (JMAP delayed send) is not leased before `holdUntil`; remove() before then cancels it
            const next = Math.max(now, req.holdUntil ?? now)
            const state = next <= now ? READY : WAITING
            let k = 0
            for (const [key, g] of groups) {
              const destId = (await this.#destId(tx, g.destination, true)) as number
              made.set(key, destId)
              const id = ids[k] as string
              const item: QueueItem = {
                id: (taken.has(id) ? `${batch}.${k + 1}` : id) as QueueId,
                traceId: req.traceId,
                tenant: req.tenant,
                destination: g.destination,
                mailFrom: req.mailFrom,
                mailParams: req.mailParams,
                rcpts: g.rcpts,
                notes: req.notes,
                origin: req.origin,
                size: part.size,
                queuedAt: now,
                nextAttemptAt: next,
                attempts: 0,
                tlsPolicy: null,
                tlsAttempts: [],
                dsn: req.dsn,
                priority: req.priority ?? 0,
                ...(req.holdUntil === undefined ? {} : { holdUntil: req.holdUntil }),
              }
              k++
              ;(items[n] as QueueItem[]).push(item)
              rows.push({ item, destId, state, at: part.at })
              if (state === READY) ready.push(destId)
              else waiting.push(next)
            }
          }
          // one statement for all of the batch's items, however many messages and destinations
          await tx.query(
            `INSERT INTO items (id, dest_id, state, next_at, priority, queued_at, attempts, tenant, size, body, body_at, data)
             SELECT u.id, u.dest_id, u.state, u.next_at, u.priority, $1, 0, u.tenant, u.size, $2, u.body_at, u.data
             FROM unnest($3::text[], $4::bigint[], $5::int[], $6::bigint[], $7::int[], $8::text[], $9::bigint[],
               $10::bigint[], $11::text[]) AS u (id, dest_id, state, next_at, priority, tenant, size, body_at, data)`,
            [
              now,
              body.id,
              rows.map((x) => x.item.id),
              rows.map((x) => x.destId),
              rows.map((x) => x.state),
              rows.map((x) => x.item.nextAttemptAt),
              rows.map((x) => x.item.priority),
              rows.map((x) => x.item.tenant),
              rows.map((x) => x.item.size),
              rows.map((x) => x.at),
              rows.map((x) => encodeData(dataOf(x.item))),
            ],
          )
          return items
        })
      } catch (err) {
        // a body without a row goes now rather than at the next sweep
        await (this.#blobs as BlobStore).delete(body.id as BlobId).catch(ignore)
        throw err
      }
      for (const [key, id] of made) this.#remember(key, id)
      for (const item of out.flat()) {
        this.#itemLog(item).info('queued', {
          class: item.destination.class,
          domain: item.destination.domain,
          rcpts: item.rcpts.length,
          size: item.size,
        })
      }
      if (ready.length) await this.#announce(ready)
      if (waiting.length) this.#armAt(Math.min(...waiting))
      for (const [r, x] of todo.entries()) queued[r]?.publish(out[x.n] as QueueItem[])
      return out
    })
  }

  lease(destination: Destination, limit: number, leaseMs: number, signal?: Cancellable): Promise<readonly Lease[]> {
    return this.#call(signal, async () => {
      const now = this.#clock.now()
      const a = after()
      const destId = await this.#destId(this.#pool, destination, false)
      const expiresAt = now + leaseMs
      const held = (await this.#groupHolds([destination], now)).size > 0
      const rows = await this.#tx(async (tx) => {
        await this.#expire(tx, now, a)
        if (destId === undefined || limit <= 0 || held) return []
        await this.#promote(tx, now, a, destId)
        // ON CONFLICT: a claim that read the items before another's leases committed finds them taken here
        const claimed = await tx.query<ItemRow>(
          `WITH c AS (
             SELECT i.id FROM items i
             WHERE i.dest_id = $1 AND i.state = ${READY} AND NOT ${LEASED}
               AND NOT EXISTS (SELECT 1 FROM suspended s WHERE s.class = $6 AND s.domain = $7
                 AND (s.until IS NULL OR s.until > $5))
             ORDER BY i.priority DESC, i.queued_at, i.id LIMIT $2
             FOR UPDATE OF i SKIP LOCKED
           ), l AS (
             INSERT INTO leases (item_id, token, expires_at, holder) SELECT id, $3 || '.' || id, $4, $8 FROM c
             ON CONFLICT (item_id) DO NOTHING RETURNING item_id, token
           )
           SELECT ${ITEM_COLUMNS}, l.token FROM l JOIN items i ON i.id = l.item_id JOIN dests d ON d.id = i.dest_id`,
          [
            destId,
            limit,
            randomBytes(9).toString('base64url'),
            expiresAt,
            now,
            destination.class,
            destination.domain.toLowerCase(),
            HOLDER,
          ],
        )
        return claimed.rows
      })
      const leases: Lease[] = []
      for (const row of rows) {
        const item = decodeItem(row)
        leases.push({ item, token: row.token as string, expiresAt })
        this.#itemLog(item).debug(`leased for attempt ${item.attempts + 1}`, { expiresAt })
      }
      if (rows.length) this.#armAt(expiresAt)
      if (destId !== undefined) a.announce.delete(destId)
      await this.#settle(a)
      signal?.throwIfAborted()
      return leases.sort((x, y) => leaseOrder(x.item, y.item))
    })
  }

  ready(
    signal?: Cancellable,
  ): Promise<readonly { readonly destination: Destination; readonly count: number; readonly nextAt: number }[]> {
    return this.#call(signal, async () => {
      const now = this.#clock.now()
      const a = after()
      if (await this.#due(now, a)) this.#armAt(now)
      await this.#settle(a)
      // Both lists walk an index by destination, one probe per destination (a loose index scan): the cost follows
      // the number of destinations, not of items.
      const { rows } = await this.#pool.query<{
        data: string
        n_ready: number
        wait_next: number | null
        until: number | null
        suspended: boolean
      }>(
        `WITH RECURSIVE r AS (
           (SELECT dest_id FROM items WHERE state = ${READY} ORDER BY dest_id LIMIT 1)
           UNION ALL
           SELECT (SELECT i.dest_id FROM items i WHERE i.state = ${READY} AND i.dest_id > r.dest_id
             ORDER BY i.dest_id LIMIT 1) FROM r WHERE r.dest_id IS NOT NULL
         ), w AS (
           (SELECT dest_id, next_at FROM items WHERE state = ${WAITING} ORDER BY dest_id, next_at LIMIT 1)
           UNION ALL
           SELECT n.dest_id, n.next_at FROM w CROSS JOIN LATERAL (SELECT i.dest_id, i.next_at FROM items i
             WHERE i.state = ${WAITING} AND i.dest_id > w.dest_id ORDER BY i.dest_id, i.next_at LIMIT 1) n
         ), c AS (
           SELECT r.dest_id, (SELECT count(*) FROM (SELECT 1 FROM items i WHERE i.dest_id = r.dest_id
             AND i.state = ${READY} AND NOT ${LEASED} LIMIT ${READY_COUNT_CAP}) x) AS n
           FROM r WHERE r.dest_id IS NOT NULL
         )
         SELECT d.data, coalesce(c.n, 0) AS n_ready, w.next_at AS wait_next, s.until,
           s.class IS NOT NULL AND (s.until IS NULL OR s.until > $1) AS suspended
         FROM dests d LEFT JOIN c ON c.dest_id = d.id LEFT JOIN w ON w.dest_id = d.id
           LEFT JOIN suspended s ON s.class = d.class AND s.domain = d.domain
         WHERE d.id IN (SELECT dest_id FROM c WHERE n > 0 UNION SELECT dest_id FROM w)`,
        [now],
      )
      const out: { destination: Destination; count: number; nextAt: number }[] = []
      const dests = rows.map((r) => JSON.parse(r.data) as Destination)
      const holds = await this.#groupHolds(dests, now)
      for (const [i, r] of rows.entries()) {
        const destination = dests[i] as Destination
        const held = latestUntil(
          [
            r.suspended ? { until: r.until } : undefined,
            ...suspendKeysOf(destination)
              .slice(1)
              .map((k) => holds.get(k)),
          ],
          now,
        )
        if (held === null) continue
        const until = held ?? 0
        const at = r.n_ready > 0 ? now : (r.wait_next as number)
        out.push({ destination, count: until > now ? 0 : r.n_ready, nextAt: Math.max(at, until) })
      }
      return out.sort((x, y) => x.nextAt - y.nextAt)
    })
  }

  body(id: QueueId, signal?: Cancellable): Promise<ReadableStream<Uint8Array>> {
    return this.#call(signal, async () => {
      const notFound = () => queueError('QUEUE_NOT_FOUND', `queue item ${id} not found`)
      const bodyOf = async () =>
        (
          await this.#pool.query<{ body: string; body_at: number; size: number }>(
            'SELECT body, body_at, size FROM items WHERE id = $1',
            [id],
          )
        ).rows[0]
      const row = await bodyOf()
      if (!row) throw notFound()
      try {
        const start = NONCE_BYTES + row.body_at
        return await (this.#blobs as BlobStore).get(row.body as BlobId, { start, end: start + row.size }, signal)
      } catch (err) {
        // the item ended (and its body went) between the read and the open
        if (!(await bodyOf())) throw notFound()
        throw io(err)
      }
    })
  }

  complete(lease: Lease, rcpts: readonly QueueRecipient[], signal?: Cancellable): Promise<void> {
    return this.#finish(lease, rcpts, null, signal)
  }

  defer(lease: Lease, nextAttemptAt: number, rcpts: readonly QueueRecipient[], signal?: Cancellable): Promise<void> {
    return this.#finish(lease, rcpts, nextAttemptAt, signal)
  }

  #lost(lease: Lease): HarakaError<QueueErrorCode> {
    return queueError('QUEUE_LEASE_LOST', `lease on ${lease.item.id} is no longer held`, undefined, true)
  }

  /** The item under `lease`, locked; QUEUE_LEASE_LOST when the lease is gone. */
  async #held(tx: Tx, lease: Lease): Promise<ItemRow> {
    const { rows } = await tx.query<ItemRow>(
      `SELECT ${ITEM_COLUMNS} FROM items i JOIN dests d ON d.id = i.dest_id
       WHERE i.id = $1 AND EXISTS (SELECT 1 FROM leases l WHERE l.item_id = i.id AND l.token = $2) FOR UPDATE OF i`,
      [lease.item.id, lease.token],
    )
    if (!rows[0]) throw this.#lost(lease)
    return rows[0]
  }

  /**
   * Records an attempt's outcomes with the item state, then fires its terminal events. Each recipient the attempt
   * covered (pending or deferred when leased) ends exactly once: an outcome the caller omits is `deferred`; when
   * every covered recipient comes back `pending`, nothing was tried and the attempt is `delayed` (v3 DELAY).
   */
  #finish(
    lease: Lease,
    outcomes: readonly QueueRecipient[],
    nextAttemptAt: number | null,
    signal: Cancellable | undefined,
  ): Promise<void> {
    return this.#call(signal, async () => {
      const now = this.#clock.now()
      const at = nextAttemptAt ?? now
      let remaining = false
      const a = await this.#tx(async (tx) => {
        const a = after()
        remaining = false
        const row = await this.#held(tx, lease)
        const held = decodeItem(row)
        const log = this.#itemLog(held)
        const attempt = held.attempts + 1
        const given = new Map(outcomes.map((r) => [r.address.address, r]))
        const replyOf = (group: readonly QueueRecipient[]) => given.get(group[0]?.address.address as string)?.lastReply
        const covered = held.rcpts.filter(pendingRcpt)
        const delayed = covered.length > 0 && covered.every((r) => given.get(r.address.address)?.status === 'pending')
        const groups = {
          delivered: [] as QueueRecipient[],
          bounced: [] as QueueRecipient[],
          deferred: [] as QueueRecipient[],
        }
        const rcpts = held.rcpts.map((r): QueueRecipient => {
          if (!pendingRcpt(r) || delayed) return r
          const o = given.get(r.address.address)
          const status = o?.status === 'delivered' || o?.status === 'bounced' ? o.status : 'deferred'
          const next: QueueRecipient = {
            ...r,
            status,
            attempts: r.attempts + 1,
            // the category is read from the reply: a new reply replaces both
            ...(o?.lastReply ? { lastReply: o.lastReply, category: o.category } : {}),
            ...(o?.dsn ? { dsn: o.dsn } : {}),
          }
          groups[status].push(next)
          return next
        })
        for (const o of outcomes) {
          const r = held.rcpts.find((x) => x.address.address === o.address.address)
          if (!r || !pendingRcpt(r)) {
            log.warn(`outcome for ${o.address.address} ignored: not a recipient this attempt covered`)
          }
        }
        remaining = rcpts.some(pendingRcpt)
        const attempts = delayed ? held.attempts : attempt
        const final = { ...held, rcpts, nextAttemptAt: at, attempts }
        if (!remaining) {
          await tx.query('DELETE FROM items WHERE id = $1', [row.id])
          a.bodies.add(row.body)
        } else {
          await tx.query('DELETE FROM leases WHERE item_id = $1', [row.id])
          await tx.query('UPDATE items SET state = $1, next_at = $2, attempts = $3, data = $4 WHERE id = $5', [
            at <= now ? READY : WAITING,
            at,
            attempts,
            encodeData(dataOf(final)),
            row.id,
          ])
          if (at <= now) a.announce.add(row.dest_id)
        }
        if (delayed) {
          const info = { retryAfterMs: Math.max(0, at - now), rcpts: covered }
          log.info(`attempt ${attempt} delayed`, { retryAfterMs: info.retryAfterMs })
          a.events.push({ item: final, end: { event: 'delayed', attempt, info } })
        }
        if (groups.delivered.length) {
          log.info(`attempt ${attempt}: delivered`, { rcpts: groups.delivered.length })
          a.events.push({
            item: final,
            end: {
              event: 'delivered',
              attempt,
              report: {
                host: '',
                ip: '',
                response: replyOf(groups.delivered) ?? { code: 250, lines: [] },
                delayMs: now - held.queuedAt,
                port: 0,
                mode: '',
                delivered: groups.delivered,
                secured: false,
                authenticated: false,
                tls: null,
              },
            },
          })
        }
        if (groups.bounced.length) {
          const error = replyOf(groups.bounced) ?? { code: 550, enhanced: '5.0.0', lines: ['bounced'] }
          log.info(`attempt ${attempt}: bounced`, { rcpts: groups.bounced.length, code: error.code })
          a.events.push({ item: final, end: { event: 'bounce', attempt, error, rcpts: groups.bounced } })
        }
        if (groups.deferred.length) {
          const error = replyOf(groups.deferred)?.lines.join(' ') ?? 'deferred'
          const info = { delayMs: Math.max(0, at - now), error, rcpts: groups.deferred }
          log.info(`attempt ${attempt}: deferred`, { rcpts: groups.deferred.length, delayMs: info.delayMs })
          a.events.push({ item: final, end: { event: 'deferred', attempt, info } })
        }
        if (!remaining) log.info('removed: no recipient left')
        return a
      })
      await this.#settle(a)
      if (remaining && at > now) this.#armAt(at)
    })
  }

  release(lease: Lease): Promise<void> {
    return this.#call(undefined, async () => {
      const destId = await this.#tx(async (tx) => {
        const row = await this.#held(tx, lease)
        await tx.query('DELETE FROM leases WHERE item_id = $1', [row.id])
        return row.dest_id
      })
      this.#itemLog(lease.item).debug('lease released')
      await this.#announce([destId])
    })
  }

  quarantine(id: QueueId, reason: string, signal?: Cancellable): Promise<void> {
    return this.#call(signal, async () => {
      const a = await this.#tx(async (tx) => {
        const a = after()
        const { rows } = await tx.query<ItemRow & { leased: boolean }>(
          `SELECT ${ITEM_COLUMNS}, ${LEASED} AS leased FROM items i JOIN dests d ON d.id = i.dest_id
           WHERE i.id = $1 FOR UPDATE OF i`,
          [id],
        )
        const row = rows[0]
        if (!row) throw queueError('QUEUE_NOT_FOUND', `queue item ${id} not found`)
        if (row.state === QUARANTINED) return a
        const item = decodeItem(row)
        const quarantined = { ...item, quarantined: { reason, at: this.#clock.now() } }
        await tx.query('DELETE FROM leases WHERE item_id = $1', [id])
        await tx.query(`UPDATE items SET state = ${QUARANTINED}, data = $1 WHERE id = $2`, [
          encodeData(dataOf(quarantined)),
          id,
        ])
        if (row.leased) this.#lostAttempt(item, item.attempts + 1, 'quarantined', a)
        this.#itemLog(item).warn(`quarantined: ${reason}`)
        return a
      })
      await this.#settle(a)
    })
  }

  get(id: QueueId, signal?: Cancellable): Promise<QueueItem | null> {
    return this.#call(signal, async () => {
      const { rows } = await this.#pool.query<ItemRow>(
        `SELECT ${ITEM_COLUMNS} FROM items i JOIN dests d ON d.id = i.dest_id WHERE i.id = $1`,
        [id],
      )
      return rows[0] ? decodeItem(rows[0]) : null
    })
  }

  list(
    filter: QueueFilter,
    page: { readonly cursor?: string; readonly limit: number },
    signal?: Cancellable,
  ): Promise<{ readonly items: readonly QueueItem[]; readonly cursor: string | null }> {
    return this.#call(signal, async () => {
      const { where, params } = filterSql(filter, this.#clock.now(), await this.#destIdsOf(filter))
      let after = ''
      if (page.cursor) {
        const [at, id] = JSON.parse(Buffer.from(page.cursor, 'base64url').toString()) as [number, string]
        params.push(at, id)
        after = `AND (i.queued_at, i.id) > ($${params.length - 1}::bigint, $${params.length}::text)`
      }
      params.push(page.limit + 1)
      const { rows } = await this.#pool.query<ItemRow>(
        `SELECT ${ITEM_COLUMNS} FROM items i JOIN dests d ON d.id = i.dest_id WHERE ${where} ${after}
         ORDER BY i.queued_at, i.id LIMIT $${params.length}`,
        params,
      )
      const items = rows.slice(0, page.limit).map(decodeItem)
      const last = items.at(-1)
      const cursor =
        rows.length > page.limit && last
          ? Buffer.from(JSON.stringify([last.queuedAt, last.id])).toString('base64url')
          : null
      return { items, cursor }
    })
  }

  retryNow(filter: QueueFilter, signal?: Cancellable): Promise<number> {
    return this.#call(signal, async () => {
      const now = this.#clock.now()
      const destIds = await this.#destIdsOf(filter)
      const { where, params } = filterSql(filter, now, destIds, 2)
      const rows = await this.#tx(async (tx) => {
        const waiting = await tx.query<{ id: string; dest_id: number }>(
          `UPDATE items SET state = ${READY}, next_at = $1 WHERE id IN (SELECT i.id FROM items i
             JOIN dests d ON d.id = i.dest_id WHERE ${where} AND i.state = ${WAITING} AND i.next_at > $1
             FOR UPDATE OF i SKIP LOCKED)
           RETURNING id, dest_id`,
          [now, ...params],
        )
        if (filter.state !== 'quarantined') return waiting.rows
        // the quarantine note is in the JSON; it is dropped in JS, as the JSON may hold text jsonb cannot
        const q = filterSql(filter, now, destIds)
        const held = await tx.query<ItemRow>(
          `SELECT ${ITEM_COLUMNS} FROM items i JOIN dests d ON d.id = i.dest_id WHERE ${q.where}
           FOR UPDATE OF i SKIP LOCKED`,
          q.params,
        )
        for (const row of held.rows) {
          const { quarantined: _q, ...item } = decodeItem(row)
          await tx.query(`UPDATE items SET state = ${READY}, next_at = $1, data = $2 WHERE id = $3`, [
            now,
            encodeData(dataOf(item)),
            row.id,
          ])
        }
        return [...waiting.rows, ...held.rows]
      })
      for (const r of rows) this.#log.child({ queue_id: r.id as QueueId }).info('retry now')
      await this.#announce(new Set(rows.map((r) => r.dest_id)))
      return rows.length
    })
  }

  remove(id: QueueId, signal?: Cancellable): Promise<boolean> {
    return this.#call(signal, async () => {
      const a = after()
      const removed = await this.#tx(async (tx) => {
        const { rows } = await tx.query<ItemRow & { leased: boolean }>(
          `SELECT ${ITEM_COLUMNS}, ${LEASED} AS leased FROM items i JOIN dests d ON d.id = i.dest_id
           WHERE i.id = $1 FOR UPDATE OF i`,
          [id],
        )
        const row = rows[0]
        if (!row) return false
        const item = decodeItem(row)
        await tx.query('DELETE FROM items WHERE id = $1', [id])
        a.bodies.add(row.body)
        if (row.leased) this.#lostAttempt(item, item.attempts + 1, 'removed by admin', a)
        this.#itemLog(item).info('removed by admin')
        return true
      })
      await this.#settle(a)
      return removed
    })
  }

  /** `until` null suspends until resumed; a time not in the future resumes. Every process reads the same row. */
  suspend(target: SuspendTarget, until: number | null): Promise<void> {
    return this.#call(undefined, async () => {
      const resume = until !== null && until <= this.#clock.now()
      const k = suspendKey(target)
      let dests: () => Promise<{ rows: { id: number }[] }>
      if ('class' in target) {
        const domain = target.domain.toLowerCase()
        if (resume)
          await this.#pool.query('DELETE FROM suspended WHERE class = $1 AND domain = $2', [target.class, domain])
        else
          await this.#pool.query(
            `INSERT INTO suspended (class, domain, until) VALUES ($1, $2, $3)
             ON CONFLICT (class, domain) DO UPDATE SET until = EXCLUDED.until`,
            [target.class, domain, until],
          )
        dests = () => this.#pool.query('SELECT id FROM dests WHERE class = $1 AND domain = $2', [target.class, domain])
      } else {
        const campaign = 'campaign' in target ? target.campaign : null
        const pool = 'pool' in target ? target.pool : null
        if (resume) await this.#pool.query('DELETE FROM suspended_groups WHERE key = $1', [k])
        else
          await this.#pool.query(
            `INSERT INTO suspended_groups (key, campaign, pool, until) VALUES ($1, $2, $3, $4)
             ON CONFLICT (key) DO UPDATE SET until = EXCLUDED.until`,
            [k, campaign, pool, until],
          )
        dests = async () => {
          const { rows } =
            campaign !== null
              ? await this.#pool.query<{ id: number; data: string }>('SELECT id, data FROM dests WHERE campaign = $1', [
                  campaign,
                ])
              : await this.#pool.query<{ id: number; data: string }>('SELECT id, data FROM dests WHERE pool = $1', [
                  pool,
                ])
          return { rows: rows.filter((r) => suspendKeysOf(JSON.parse(r.data) as Destination).includes(k)) }
        }
      }
      this.#log.info(resume ? `resumed ${k}` : `suspended ${k} until ${until ?? 'resumed'}`)
      if (resume) await this.#announce((await dests()).rows.map((r) => r.id))
      else if (until !== null) this.#armAt(until)
    })
  }

  suspension(target: SuspendTarget, signal?: Cancellable): Promise<{ readonly until: number | null } | null> {
    return this.#call(signal, async () => {
      const { rows } =
        'class' in target
          ? await this.#pool.query<{ until: number | null }>(
              'SELECT until FROM suspended WHERE class = $1 AND domain = $2',
              [target.class, target.domain.toLowerCase()],
            )
          : await this.#pool.query<{ until: number | null }>('SELECT until FROM suspended_groups WHERE key = $1', [
              suspendKey(target),
            ])
      return latestUntil(rows, this.#clock.now()) === undefined
        ? null
        : { until: (rows[0] as { until: number | null }).until }
    })
  }

  rebind(filter: QueueFilter, pool: string | null, signal?: Cancellable): Promise<number> {
    return this.#move(filter, (d) => withPool(d, pool), false, 'rebound', signal)
  }

  async bounceMatching(filter: QueueFilter, reason: string, signal?: Cancellable): Promise<number> {
    checkBounceReason(reason)
    return this.#move(filter, (d) => bounceDestination(d, reason), true, 'bounced by an operator', signal)
  }

  /** Moves the matching queued items, neither leased nor quarantined, to destination `to(old)`; `due`: ready now. */
  #move(
    filter: QueueFilter,
    to: (d: Destination) => Destination,
    due: boolean,
    what: string,
    signal?: Cancellable,
  ): Promise<number> {
    return this.#call(signal, async () => {
      const now = this.#clock.now()
      const { where, params } = filterSql(filter, now, await this.#destIdsOf(filter))
      const { rows: matched } = await this.#pool.query<{ id: string }>(
        `SELECT i.id FROM items i JOIN dests d ON d.id = i.dest_id
         WHERE ${where} AND i.state IN (${READY}, ${WAITING}) AND NOT ${LEASED}`,
        params,
      )
      const moved: { id: string; dest: number }[] = []
      // a batch per transaction, so a large move holds its row locks briefly
      for (let k = 0; k < matched.length; k += BATCH) {
        const batch = matched.slice(k, k + BATCH).map((r) => r.id)
        moved.push(
          ...(await this.#tx(async (tx) => {
            // locked and checked again: a lease may have taken one since the select
            const { rows } = await tx.query<{ id: string; dest_id: number; next_at: number; dest: string }>(
              `SELECT i.id, i.dest_id, i.next_at, d.data AS dest FROM items i JOIN dests d ON d.id = i.dest_id
               WHERE i.id = ANY($1::text[]) AND i.state IN (${READY}, ${WAITING}) AND NOT ${LEASED}
               FOR UPDATE OF i SKIP LOCKED`,
              [batch],
            )
            const out: { id: string; dest: number }[] = []
            const ids = new Map<number, number | null>()
            for (const row of rows) {
              if (!ids.has(row.dest_id)) {
                const next = (await this.#destId(tx, to(JSON.parse(row.dest) as Destination), true)) as number
                ids.set(row.dest_id, next === row.dest_id && !due ? null : next)
              }
              const dest = ids.get(row.dest_id) as number | null
              if (dest === null) continue
              const at = due ? Math.min(row.next_at, now) : row.next_at
              await tx.query('UPDATE items SET dest_id = $1, state = $2, next_at = $3 WHERE id = $4', [
                dest,
                at <= now ? READY : WAITING,
                at,
                row.id,
              ])
              out.push({ id: row.id, dest })
            }
            return out
          })),
        )
      }
      for (const m of moved) this.#log.child({ queue_id: m.id as QueueId }).info(what)
      await this.#announce(new Set(moved.map((m) => m.dest)))
      return moved.length
    })
  }

  stats(signal?: Cancellable): Promise<QueueStats> {
    return this.#call(signal, async () => {
      const now = this.#clock.now()
      const a = after()
      if (await this.#due(now, a)) this.#armAt(now)
      await this.#settle(a)
      const { rows } = await this.#pool.query<{
        class: TrafficClass
        ready: number
        deferred: number
        leased: number
        quarantined: number
        bytes: number
      }>(
        `SELECT d.class, count(*) FILTER (WHERE i.state = ${READY} AND l.item_id IS NULL)::int8 AS ready,
           count(*) FILTER (WHERE i.state = ${WAITING})::int8 AS deferred, count(l.item_id)::int8 AS leased,
           count(*) FILTER (WHERE i.state = ${QUARANTINED})::int8 AS quarantined, sum(i.size)::int8 AS bytes
         FROM items i JOIN dests d ON d.id = i.dest_id LEFT JOIN leases l ON l.item_id = i.id GROUP BY d.class`,
      )
      const byClass = new Map<TrafficClass, number>()
      const byClassState: { class: TrafficClass; state: QueueState; count: number }[] = []
      let items = 0
      let bytes = 0
      for (const r of rows) {
        let total = 0
        for (const state of ['ready', 'deferred', 'leased', 'quarantined'] as const) {
          if (r[state] > 0) byClassState.push({ class: r.class, state, count: r[state] })
          total += r[state]
        }
        byClass.set(r.class, total)
        items += total
        bytes += r.bytes
      }
      const oldest = (await this.#pool.query<{ at: number | null }>('SELECT min(queued_at) AS at FROM items')).rows[0]
        ?.at as number | null
      return { items, bytes, byClass, oldest, byClassState }
    })
  }

  /**
   * One aggregate over the matching items in the database (it holds no per-destination counters); only the page of
   * groups comes back. `COLLATE "C"` orders keys by code point, as the other stores do, whatever the database locale.
   */
  async summary(
    by: QueueGroupBy,
    filter: QueueGroupFilter,
    page: { readonly cursor?: string; readonly limit: number; readonly categories?: boolean },
    signal?: Cancellable,
  ): Promise<{ readonly groups: readonly QueueGroup[]; readonly cursor: string | null }> {
    // a bad cursor is the caller's error: a RangeError, not a store failure
    const after = afterGroup(page.cursor)
    return this.#call(signal, async () => {
      const key = `${GROUP_SQL[by]} COLLATE "C"`
      const parts: string[] = []
      const params: unknown[] = []
      const p = (v: unknown) => {
        params.push(v)
        return `$${params.length}`
      }
      if (filter.class !== undefined) parts.push(`d.class = ${p(filter.class)}`)
      if (filter.domain !== undefined) parts.push(`lower(d.domain) = ${p(filter.domain.toLowerCase())}`)
      if (filter.tenant !== undefined) parts.push(`i.tenant = ${p(filter.tenant)}`)
      if (filter.campaign !== undefined) parts.push(`d.campaign = ${p(filter.campaign)}`)
      if (filter.pool !== undefined) parts.push(`d.pool = ${p(filter.pool)}`)
      if (after?.key === null) parts.push(`${GROUP_SQL[by]} IS NOT NULL`)
      else if (after) parts.push(`${key} > ${p(after.key)}`)
      const filtered = params.length
      const { rows } = await this.#pool.query<{
        key: string | null
        ready: number
        deferred: number
        leased: number
        quarantined: number
        next_at: number | null
        oldest: number
      }>(
        `SELECT ${key} AS key, count(*) FILTER (WHERE i.state = ${READY} AND l.item_id IS NULL)::int8 AS ready,
           count(*) FILTER (WHERE i.state = ${WAITING})::int8 AS deferred, count(l.item_id)::int8 AS leased,
           count(*) FILTER (WHERE i.state = ${QUARANTINED})::int8 AS quarantined,
           min(i.next_at) FILTER (WHERE i.state = ${WAITING}) AS next_at, min(i.queued_at) AS oldest
         FROM items i JOIN dests d ON d.id = i.dest_id LEFT JOIN leases l ON l.item_id = i.id
         WHERE ${parts.length ? parts.join(' AND ') : 'true'}
         GROUP BY 1 ORDER BY 1 NULLS FIRST LIMIT ${p(page.limit + 1)}`,
        params,
      )
      const shown = rows.slice(0, page.limit)
      const categories = new Map<string | null, Partial<Record<BounceCategory, number>>>()
      if (page.categories && shown.length) {
        // the page's groups only: one pass over their waiting items' recipients
        params.length = filtered
        const named = shown.flatMap((g) => (g.key === null ? [] : [g.key]))
        const of = [`${GROUP_SQL[by]} = ANY(${p(named)}::text[])`]
        if (shown.some((g) => g.key === null)) of.push(`${GROUP_SQL[by]} IS NULL`)
        const cats = await this.#pool.query<{ key: string | null; category: BounceCategory; n: number }>(
          `SELECT ${GROUP_SQL[by]} AS key, r ->> 'category' AS category, count(*)::int8 AS n
           FROM items i JOIN dests d ON d.id = i.dest_id, json_array_elements(i.data::json -> 'rcpts') r
           WHERE i.state = ${WAITING} AND r ->> 'status' = 'deferred' AND r ->> 'category' IS NOT NULL
             AND ${[...parts, `(${of.join(' OR ')})`].join(' AND ')}
           GROUP BY 1, 2`,
          params,
        )
        for (const r of cats.rows) categories.set(r.key, { ...categories.get(r.key), [r.category]: r.n })
      }
      const groups = shown.map((r) => ({
        key: r.key,
        ready: r.ready,
        deferred: r.deferred,
        leased: r.leased,
        quarantined: r.quarantined,
        oldest: r.oldest,
        nextAttempt: r.next_at,
        ...(page.categories && { categories: categories.get(r.key) ?? {} }),
      }))
      return {
        groups,
        cursor: rows.length > page.limit ? groupCursor((groups.at(-1) as QueueGroup).key) : null,
      }
    })
  }

  onReady(listener: (destination: Destination) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * A wake-up from outside: `target` is a destination's `dests.id` (what a change feed on `items` sees), its
   * `destKey`, or `'*'` for everything due. It announces the destination when it has unleased ready items; it is only
   * a hint, so a wrong or late one costs a query and nothing else. Wakes only this process: `hintQueue` (index.ts)
   * reaches every worker of a supervised install.
   */
  hint(target: number | string): Promise<void> {
    return this.#call(undefined, async () => {
      if (target === '*') {
        await this.#wake()
        const { rows } = await this.#pool.query<{ dest_id: number }>(
          `WITH RECURSIVE r AS (
             (SELECT dest_id FROM items WHERE state = ${READY} ORDER BY dest_id LIMIT 1)
             UNION ALL
             SELECT (SELECT i.dest_id FROM items i WHERE i.state = ${READY} AND i.dest_id > r.dest_id
               ORDER BY i.dest_id LIMIT 1) FROM r WHERE r.dest_id IS NOT NULL
           ) SELECT dest_id FROM r WHERE dest_id IS NOT NULL`,
        )
        return this.#announce(rows.map((r) => r.dest_id))
      }
      if (typeof target === 'number') return this.#announce([target])
      const { rows } = await this.#pool.query<{ id: number }>('SELECT id FROM dests WHERE key = $1', [target])
      return this.#announce(rows.map((r) => r.id))
    })
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#timer)
    this.#sweepAbort.abort()
    await this.opened.catch(ignore)
    await Promise.allSettled([...this.#inflight, this.#sweep])
    this.#listeners.clear()
    await this.#pool.end()
    await this.#blobs?.close()
  }
}

export function createPostgresQueueStore(options: PostgresQueueStoreOptions): PostgresQueueStore {
  return new PostgresQueueStore(options)
}
