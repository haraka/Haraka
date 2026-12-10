import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp, { type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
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
  retryBusy,
} from '@haraka/core'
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
  NONCE_BYTES,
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
  withPool,
  writeBodies,
} from '@haraka/queue'
import type { BlobStore } from '@haraka/core/blob'
import { LEASED, MIGRATIONS, QUARANTINED, READY, SCHEMA_VERSION, WAITING } from './schema.ts'

export interface SqliteQueueStoreOptions {
  /** Holds `queue.sqlite` and, unless `blobs` is given, the message bodies in `bodies/` (@haraka/blob-fs). */
  readonly dir: string
  /** Where bodies go; the store owns it and closes it. Never a blob store shared with the mail store (see sweep). */
  readonly blobs?: BlobStore
  readonly clock?: Clock
  /** Lines about one item carry its `queue_id`; others carry the scope of the logger passed in (`worker:3`). */
  readonly log?: Logger
  /**
   * False (queue.ini `[main] fsync = false`): commits run `synchronous = OFF` and bodies are not fsynced. A process
   * crash loses nothing; a power loss or kernel crash can lose mail already accepted. Default true.
   */
  readonly fsync?: boolean
  /** The terminal events of each attempt, after their outcome is durable. */
  readonly onAttemptEnd?: (item: QueueItem, end: AttemptEnd) => void
  /**
   * A destination has ready items again after none, by new mail or a retry come due: tell the other processes that
   * share the file (`hintQueue`), whose schedulers stopped looking at it once they found it empty.
   */
  readonly notify?: (destId: number) => void
}

/** Rows one promotion or expiry pass changes in one transaction; a larger backlog continues on the next tick. */
const BATCH = 5000
/** Commits between WAL checkpoints: each touches a handful of pages, so about SQLite's default of 1000 pages. */
const CHECKPOINT_COMMITS = 200
/** The WAL file size past which a checkpoint empties it (`SqliteQueueStore.#checkpoint`). */
const WAL_LIMIT_BYTES = 16 * 1024 * 1024
/** A body blob without a row this old is an orphan of a crash between the blob commit and the row commit. */
const SWEEP_GRACE_MS = 3_600_000
const SWEEP_EVERY_MS = 6 * 3_600_000
/**
 * How long `lease` goes without looking for expired leases, unless one of this process's own is due. Every read of the
 * shared file starts a read transaction that reloads pages another process changed; a look per lease cost about 5 %
 * of a busy worker's CPU. The timers (`#wake`) and `ready()` still expire leases when they are due.
 */
const EXPIRE_EVERY_MS = 1000
const MAX_TIMER_MS = 2 ** 31 - 1
const SAFE_ID = /^[A-Za-z0-9.-]+$/
const SQLITE_BUSY = 5
const BUSY_TIMEOUT_MS = 5000
/**
 * How long a write waits for the file's write lock before it fails. Waiting blocks nothing, and while other processes
 * fsync the WAL (macOS: F_FULLFSYNC) a commit can hold the lock for 100-300 ms, so a process can lose it for seconds.
 */
const WRITE_LOCK_WAIT_MS = 30_000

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

const KEY_FIELDS = new Set(['class', 'domain', 'transport', 'relay'])

/**
 * The destination's identity, which picks its `dests` row. Any field beyond the four of today (an operator's bounce, an egress pool) is part of it too, so a new field splits queues without a change here; `dests.data` keeps the whole
 * destination.
 */
export function destKey(d: Destination): string {
  const base = `${d.class}|${d.domain.toLowerCase()}|${d.transport}|${d.relay ? `${d.relay.host}:${d.relay.port}` : ''}`
  const extra = Object.entries(d)
    .filter(([k, v]) => !KEY_FIELDS.has(k) && v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
  return extra.length ? `${base}|${JSON.stringify(extra)}` : base
}

/** `pid@process start`: a lease whose holder process is gone is taken back at open, before it expires. */
const HOLDER = `${process.pid}@${Math.round(performance.timeOrigin)}`

function holderGone(holder: string): boolean {
  const [pidText, origin] = holder.split('@')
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

const plain = (a: { address: string; user: string | null; host: string | null; original: string }): PlainAddress => ({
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
  seq: number
  id: string
  state: number
  next_at: number
  priority: number
  queued_at: number
  attempts: number
  lease_token: string | null
  tenant: string | null
  size: number
  body: string
  data: string
  dest: string
}

const ITEM_COLUMNS =
  'i.seq, i.id, i.state, i.next_at, i.priority, i.queued_at, i.attempts, i.lease_token, i.tenant, i.size, i.body, i.data, d.data AS dest'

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

/**
 * The SQL condition and parameters of a QueueFilter over `items i JOIN dests d`. A domain is matched by its `dests`
 * ids (`destIds`), so the planner walks `items_dest` in age order: matching `d.domain` instead, it walks the whole age
 * index for a rare domain (the file has no statistics to tell it otherwise).
 */
function filterSql(
  f: QueueFilter,
  now: number,
  destIds: readonly number[],
): { where: string; params: SQLInputValue[] } {
  const parts: string[] = []
  const params: SQLInputValue[] = []
  if (f.class !== undefined) {
    parts.push('d.class = ?')
    params.push(f.class)
  }
  if (f.domain !== undefined || f.campaign !== undefined || f.pool !== undefined) {
    parts.push(destIds.length === 1 ? 'i.dest_id = ?' : `i.dest_id IN (${destIds.map(() => '?').join(', ')})`)
    params.push(...destIds)
  }
  if (f.tenant !== undefined) {
    parts.push('i.tenant = ?')
    params.push(f.tenant)
  }
  if (f.from !== undefined) {
    parts.push(`instr(lower(json_extract(i.data, '$.mailFrom.address')), ?) > 0`)
    params.push(f.from.toLowerCase())
  }
  if (f.rcpt !== undefined) {
    parts.push(
      `EXISTS (SELECT 1 FROM json_each(i.data, '$.rcpts') r WHERE instr(lower(json_extract(r.value, '$.address.address')), ?) > 0)`,
    )
    params.push(f.rcpt.toLowerCase())
  }
  if (f.state !== undefined) {
    const states: Record<QueueState, string> = {
      ready: `(i.state = ${READY} OR (i.state = ${WAITING} AND i.next_at <= ?))`,
      deferred: `(i.state = ${WAITING} AND i.next_at > ?)`,
      leased: `i.state = ${LEASED}`,
      quarantined: `i.state = ${QUARANTINED}`,
    }
    parts.push(states[f.state])
    if (f.state === 'ready' || f.state === 'deferred') params.push(now)
  }
  if (f.olderThan !== undefined) {
    parts.push('i.queued_at < ?')
    params.push(f.olderThan)
  }
  if (f.category !== undefined) {
    parts.push(`EXISTS (SELECT 1 FROM json_each(i.data, '$.rcpts') r WHERE ${DEFERRED_RCPT} AND ${RCPT_CATEGORY} = ?)`)
    params.push(f.category)
  }
  return { where: parts.length ? parts.join(' AND ') : '1', params }
}

const DEFERRED_RCPT = "json_extract(r.value, '$.status') = 'deferred'"
const RCPT_CATEGORY = "json_extract(r.value, '$.category')"

/** A group's key over `dests d` (`d.data` is the destination's JSON, with its tenant). */
const GROUP_SQL: Readonly<Record<QueueGroupBy, string>> = {
  domain: 'lower(d.domain)',
  tenant: "json_extract(d.data, '$.tenant')",
  campaign: 'd.campaign',
  pool: 'd.pool',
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

/** Opens `file` with WAL and the queue's pragmas, and brings its schema to SCHEMA_VERSION. */
export function openQueueDb(file: string, fsync: boolean): DatabaseSync {
  const db = new DatabaseSync(file)
  // busy_timeout first: the workers of `nodes > 0` open the file together and race for the WAL switch
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
  // NORMAL: a COMMIT only writes the WAL; the store fsyncs the WAL off the event loop before a call resolves
  retryBusy(() =>
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = ${fsync ? 'NORMAL' : 'OFF'}; PRAGMA foreign_keys = ON`),
  )
  // the page cache is the only memory that grows with the queue; 8 MB keeps the hot index pages of a million items
  db.exec('PRAGMA cache_size = -8000')
  // checkpoints run after a WAL fsync (`SqliteQueueStore.#sync`), not inside whichever commit crosses the threshold:
  // a lease commit that ran one took 20-50 ms instead of under 1 ms
  db.exec('PRAGMA wal_autocheckpoint = 0')
  const version = () => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (version() > SCHEMA_VERSION)
    throw queueError('QUEUE_CORRUPT', `queue schema ${version()} is newer than this server (${SCHEMA_VERSION})`)
  if (version() < SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE')
    try {
      // another process may have migrated it while this one waited for the lock
      for (let v = version(); v < SCHEMA_VERSION; v++) db.exec(MIGRATIONS[v] as string)
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  return db
}

/** What a write transaction leaves to do once it is durable. */
interface After {
  readonly events: { item: QueueItem; end: AttemptEnd }[]
  readonly blobs: string[]
  readonly announce: Set<number>
  /** Destinations that had no ready items before: the other processes are told (`notify`). */
  readonly woke: Set<number>
}

const after = (): After => ({ events: [], blobs: [], announce: new Set(), woke: new Set() })

/** A write transaction's body, waiting for the next write round (`SqliteQueueStore.#tx`). */
interface Write {
  readonly fn: () => unknown
  readonly resolve: (out: unknown) => void
  readonly reject: (err: unknown) => void
}

/**
 * The SQLite queue store: the queue entries in one WAL file that every process of the server opens, the bodies in a
 * blob store. Nothing per item is held in memory, so a million deferred items cost disk, not worker RAM. A claim is
 * one UPDATE in a write transaction, which SQLite serialises across processes, so the processes share every
 * destination without partitioning the queue. The package README has the schema and its limits.
 */
export class SqliteQueueStore implements QueueStore {
  readonly name = 'sqlite'
  /** Resolves once the file is open; every method waits for it. */
  readonly opened: Promise<void>
  readonly #file: string
  readonly #clock: Clock
  readonly #log: Logger
  readonly #fsync: boolean
  readonly #onAttemptEnd: ((item: QueueItem, end: AttemptEnd) => void) | undefined
  readonly #notify: ((destId: number) => void) | undefined
  readonly #listeners = new Set<(destination: Destination) => void>()
  readonly #inflight = new Set<Promise<unknown>>()
  readonly #sweepAbort = new AbortController()
  #db: DatabaseSync | undefined
  #blobs: BlobStore | undefined
  #s: ReturnType<typeof prepare> | undefined
  #wal: Promise<FileHandle> | undefined
  #walSync: { running?: Promise<void>; queued?: Promise<void> } = {}
  #timer: NodeJS.Timeout | undefined
  #timerAt = Number.POSITIVE_INFINITY
  #sweep: Promise<void> | undefined
  #commits = 0
  /** When `lease` next looks for expired leases. */
  #expireAt = 0
  readonly #writes: Write[] = []
  #writing: Promise<void> | undefined
  #closed = false

  constructor(options: SqliteQueueStoreOptions) {
    const dir = path.resolve(options.dir)
    this.#file = path.join(dir, 'queue.sqlite')
    this.#clock = options.clock ?? systemClock
    this.#log = (options.log ?? createLogger({ sinks: [] }, { scope: 'boot' })).child({ origin: 'queue' })
    this.#fsync = options.fsync ?? true
    this.#onAttemptEnd = options.onAttemptEnd
    this.#notify = options.notify
    this.opened = this.#open(dir, options.blobs)
    // Callers see an open failure on their first call; this keeps it from also being an unhandled rejection.
    this.opened.catch(ignore)
  }

  async #open(dir: string, blobs: BlobStore | undefined): Promise<void> {
    try {
      await fsp.mkdir(dir, { recursive: true })
      this.#blobs = blobs ?? (await createFsBlobStore({ dir: path.join(dir, 'bodies'), fsync: this.#fsync }))
      this.#db = openQueueDb(this.#file, this.#fsync)
      this.#s = prepare(this.#db)
    } catch (err) {
      throw io(err)
    }
    if (this.#closed) return
    const reclaimed = await this.#reclaim()
    const s = this.#s
    const counts = s.counts.get() as Record<string, number | null>
    this.#log.info(`opened ${this.#file}`, {
      ready: counts.ready ?? 0,
      waiting: counts.waiting ?? 0,
      leased: counts.leased ?? 0,
      quarantined: counts.quarantined ?? 0,
      ...(reclaimed ? { reclaimed } : {}),
    })
    this.#sweep = this.#maybeSweep()
    await this.#wake()
  }

  /** Leases of processes that are gone expire now: their attempts ended without them. */
  async #reclaim(): Promise<number> {
    let n = 0
    const s = this.#stmts
    for (const { lease_holder } of s.holders.all() as { lease_holder: string }[]) {
      if (holderGone(lease_holder)) n += Number((await this.#tx(() => s.reclaim.run(lease_holder))).changes)
    }
    return n
  }

  /**
   * Removes orphaned body blobs, at most once per SWEEP_EVERY_MS over all processes: the `meta` row is the claim, so
   * two processes never sweep one blob directory together.
   */
  async #maybeSweep(): Promise<void> {
    const now = this.#clock.now()
    const s = this.#stmts
    let claimed: boolean
    try {
      claimed = (await this.#tx(() => s.claimSweep.run(now, now - SWEEP_EVERY_MS).changes)) > 0
    } catch (err) {
      // the claim joins this process's first write round; a round that fails (a full disk, a lock held past the
      // wait) takes it along, and the next start sweeps
      this.#log.warn(`body sweep skipped: ${(err as Error).message}`)
      return
    }
    if (!claimed) return
    try {
      const { removed, bytes } = await (this.#blobs as BlobStore).sweep(
        (id) => s.bodyRefs.get(id) !== undefined,
        { graceMs: SWEEP_GRACE_MS },
        this.#sweepAbort.signal,
      )
      if (removed) this.#log.info('removed orphaned bodies', { removed, bytes })
    } catch (err) {
      if (!this.#sweepAbort.signal.aborted) this.#log.error('body sweep failed', err as Error)
    }
  }

  get #stmts(): ReturnType<typeof prepare> {
    return this.#s as ReturnType<typeof prepare>
  }

  /**
   * A write transaction. `fn` runs synchronously, so no other call of this process interleaves; it joins this
   * process's next write round, where every write waiting for the file's write lock runs in one transaction, each in
   * its own savepoint (a write that throws undoes only itself).
   */
  #tx<T>(fn: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#writes.push({ fn, resolve: resolve as (out: unknown) => void, reject })
      this.#writing ??= new Promise<void>((r) => setImmediate(r)).then(() => this.#writeRounds())
    })
  }

  async #writeRounds(): Promise<void> {
    while (this.#writes.length) {
      try {
        await this.#begin()
      } catch (err) {
        for (const w of this.#writes.splice(0)) w.reject(err)
        break
      }
      this.#round(this.#writes.splice(0))
    }
    this.#writing = undefined
  }

  /** Runs `round` in the open transaction and commits it. */
  #round(round: readonly Write[]): void {
    const db = this.#db as DatabaseSync
    const results: { ok: boolean; value: unknown }[] = []
    let failed: { err: unknown } | null = null
    for (const w of round) {
      db.exec('SAVEPOINT w')
      try {
        results.push({ ok: true, value: w.fn() })
        db.exec('RELEASE w')
      } catch (err) {
        results.push({ ok: false, value: err })
        // SQLite rolled the whole transaction back (an I/O error, a full disk): the writes before this are gone too
        if (!db.isTransaction) {
          failed = { err }
          break
        }
        db.exec('ROLLBACK TO w')
        db.exec('RELEASE w')
      }
    }
    if (!failed) {
      try {
        db.exec('COMMIT')
        this.#commits++
      } catch (err) {
        if (db.isTransaction) db.exec('ROLLBACK')
        failed = { err }
      }
    }
    for (const [i, w] of round.entries()) {
      const r = results[i]
      if (r && !r.ok) w.reject(r.value)
      else if (failed) w.reject(failed.err)
      else w.resolve(r?.value)
    }
  }

  /**
   * Takes the file's write lock. SQLite's busy handler would wait for it with the event loop blocked (Node's SQLite on
   * macOS sleeps a whole second per try), and while other processes keep the lock busy it can lose for seconds; here a
   * busy lock is tried again after a short timer, so the process serves everything else meanwhile, and the writes
   * queued in the wait share the transaction.
   */
  async #begin(): Promise<void> {
    const db = this.#db as DatabaseSync
    const end = this.#clock.now() + WRITE_LOCK_WAIT_MS
    for (let wait = 1; ; wait = Math.min(wait * 2, 16)) {
      db.exec('PRAGMA busy_timeout = 0')
      try {
        db.exec('BEGIN IMMEDIATE')
        return
      } catch (err) {
        if ((err as { errcode?: number }).errcode !== SQLITE_BUSY || this.#clock.now() > end) throw err
      } finally {
        db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
      }
      await new Promise((r) => setTimeout(r, wait * (0.5 + Math.random())))
    }
  }

  /** Group commit of the WAL: a caller is covered by an fsync that starts after its call. */
  #sync(): Promise<void> {
    if (!this.#fsync) {
      this.#checkpoint()
      return Promise.resolve()
    }
    const st = this.#walSync
    if (st.queued) return st.queued
    const start = (): Promise<void> => {
      const run = (async () => {
        // the WAL exists while this connection is open, and the store has written to it before any sync
        this.#wal ??= fsp.open(`${this.#file}-wal`, 'r+')
        await (await this.#wal).sync()
        this.#checkpoint()
      })().finally(() => {
        if (st.running === run) st.running = undefined
      })
      st.running = run
      st.queued = undefined
      return run
    }
    if (!st.running) return start()
    st.queued = st.running.then(start, start)
    return st.queued
  }

  /**
   * A PASSIVE checkpoint once enough commits piled up: it waits for no other process's reader or writer. The WAL starts
   * over only when a writer finds all of it checkpointed, and while other processes write, another commit lands between
   * a PASSIVE checkpoint and the next write: the WAL grew without bound (87 GB in a 16-process fill). Past
   * WAL_LIMIT_BYTES a TRUNCATE checkpoint follows, which holds the write lock while it copies the rest and then empties
   * the file. It waits neither for the lock nor for readers (busy_timeout 0, as in `#begin`): a busy try is repeated
   * after the next sync.
   */
  #checkpoint(): void {
    // the WAL exists while this connection is open
    const big = fs.statSync(`${this.#file}-wal`).size > WAL_LIMIT_BYTES
    if (this.#commits < CHECKPOINT_COMMITS && !big) return
    this.#commits = 0
    const db = this.#db as DatabaseSync
    const s = this.#stmts
    s.checkpoint.get()
    if (!big) return
    db.exec('PRAGMA busy_timeout = 0')
    try {
      s.truncate.get()
    } finally {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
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
      // SQLite and blob store errors become QUEUE_IO; an abort stays the caller's reason
      if (signal?.aborted && err === signal.reason) throw err
      throw io(err)
    } finally {
      this.#inflight.delete(p)
    }
  }

  #destIdsOf(f: QueueFilter): number[] {
    if (f.domain === undefined && f.campaign === undefined && f.pool === undefined) return []
    const rows = this.#stmts.destsMatching.all(f.domain?.toLowerCase() ?? null, f.campaign ?? null, f.pool ?? null) as {
      id: number
    }[]
    return rows.map((r) => r.id)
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

  /** After a write: durable first, then bodies deleted, events fired and destinations announced. */
  async #settle(a: After): Promise<void> {
    if (a.events.length || a.blobs.length) await this.#sync()
    for (const id of a.blobs) {
      // a failed delete leaves an orphan for the sweep
      await (this.#blobs as BlobStore).delete(id as BlobId).catch((err: unknown) => {
        this.#log.warn(`cannot delete body ${id}: ${(err as Error).message}`)
      })
    }
    for (const { item, end } of a.events) this.#emit(item, end)
    this.#announce(a.announce)
    this.#notifyWoken(a.woke)
  }

  #notifyWoken(destIds: Iterable<number>): void {
    if (this.#closed || !this.#notify) return
    for (const id of destIds) this.#notify(id)
  }

  /** True when the destination has no ready items: a write that makes some wakes the other processes. */
  #idle(destId: number): boolean {
    return (this.#stmts.destById.get(destId) as { n_ready: number } | undefined)?.n_ready === 0
  }

  /** `until` when the destination is suspended now (null: until resumed), undefined when it is not. */
  #suspendedUntil(d: Destination, now: number): number | null | undefined {
    const s = this.#stmts
    const rows = [s.suspendedOne.get(d.class, d.domain.toLowerCase()) as { until: number | null } | undefined]
    for (const key of suspendKeysOf(d).slice(1)) rows.push(s.suspendedGroup.get(key) as { until: number | null })
    return latestUntil(rows, now)
  }

  /** onReady for each destination with ready items that is not suspended. */
  #announce(destIds: Iterable<number>): void {
    if (this.#closed || this.#listeners.size === 0) return
    const now = this.#clock.now()
    for (const id of destIds) {
      const row = this.#stmts.destById.get(id) as { data: string; n_ready: number } | undefined
      if (!row || row.n_ready === 0) continue
      const d = JSON.parse(row.data) as Destination
      if (this.#suspendedUntil(d, now) !== undefined) continue
      for (const listener of this.#listeners) {
        try {
          listener(d)
        } catch (err) {
          this.#log.error('onReady listener failed', err as Error)
        }
      }
    }
  }

  /** The `deferred` event of an attempt that ended without its holder: expiry, crash, removal, quarantine. */
  #lostAttempt(item: QueueItem, attempt: number, why: string, a: After): void {
    const rcpts = item.rcpts.filter(pendingRcpt).map((r) => ({ ...r, status: 'deferred' as const }))
    this.#itemLog(item).warn(`attempt ${attempt} lost: ${why}`)
    a.events.push({ item, end: { event: 'deferred', attempt, info: { delayMs: 0, error: why, rcpts } } })
  }

  /** Expired leases become ready, each with one `deferred` for the lost attempt. True when more are left. */
  async #expire(now: number, a: After): Promise<boolean> {
    const s = this.#stmts
    const rows = s.expired.all(now, BATCH) as unknown as ItemRow[]
    this.#expireAt = rows.length === BATCH ? now : now + EXPIRE_EVERY_MS
    if (rows.length === 0) return false
    await this.#tx(() => {
      for (const row of rows) {
        const attempt = row.attempts + 1
        if (s.expire.run(now, attempt, row.seq, row.lease_token).changes === 0) continue
        const item = { ...decodeItem(row), nextAttemptAt: now, attempts: attempt }
        this.#lostAttempt(item, attempt, 'lease expired', a)
        a.announce.add((s.destOfSeq.get(row.seq) as { dest_id: number }).dest_id)
      }
    })
    return rows.length === BATCH
  }

  /** Waiting items now due become ready. True when more are left. */
  async #promote(now: number, a: After, destId?: number): Promise<boolean> {
    const s = this.#stmts
    let budget = BATCH
    const dests = destId === undefined ? (s.dueDests.all(now, BATCH) as { id: number }[]).map((r) => r.id) : [destId]
    await this.#tx(() => {
      for (const id of dests) {
        if (budget <= 0) break
        const idle = this.#idle(id)
        const n = Number(s.promote.run(id, now, budget).changes)
        if (n && idle) a.woke.add(id)
        budget -= n
        if (n) a.announce.add(id)
      }
    })
    return budget <= 0
  }

  /** Expiry, promotion and ended suspensions due now; true when a batch limit left work for the next tick. */
  async #due(now: number, a: After): Promise<boolean> {
    const s = this.#stmts
    const [expiring, resumed, groups, promoting] = await Promise.all([
      this.#expire(now, a),
      this.#tx(() => s.endSuspensions.all(now) as { class: string; domain: string }[]),
      this.#tx(() => s.endGroupSuspensions.all(now) as { key: string; campaign: string | null; pool: string | null }[]),
      this.#promote(now, a),
    ])
    for (const r of resumed)
      for (const { id } of s.destsOf.all(r.class, r.domain) as { id: number }[]) a.announce.add(id)
    for (const g of groups) for (const id of this.#groupDests(g)) a.announce.add(id)
    return expiring || promoting
  }

  #armAt(at: number): void {
    if (this.#closed || at >= this.#timerAt) return
    clearTimeout(this.#timer)
    this.#timerAt = at
    const delay = Math.min(Math.max(0, at - this.#clock.now()), MAX_TIMER_MS)
    this.#timer = setTimeout(() => void this.#wake(), delay)
    this.#timer.unref()
  }

  /** The earliest due time in the file (any process's items): next promotion, lease expiry or suspension end. */
  #nextDue(): number {
    const row = this.#stmts.nextDue.get() as { at: number | null }
    return row.at ?? Number.POSITIVE_INFINITY
  }

  /**
   * The timer: what is due now, then the timer is armed for the next due time. The workers of `nodes > 0` each arm
   * one; the first to wake claims the work in a transaction and announces it to its own scheduler, and the others
   * find nothing left. Changes by another process are seen at the next wake or `ready()`, which the scheduler calls
   * on its poll; there is no file watch to miss events.
   */
  #wake(): Promise<void> {
    clearTimeout(this.#timer)
    this.#timerAt = Number.POSITIVE_INFINITY
    if (this.#closed) return Promise.resolve()
    const a = after()
    const p = (async () => {
      try {
        const more = await this.#due(this.#clock.now(), a)
        this.#armAt(more ? this.#clock.now() : this.#nextDue())
      } catch (err) {
        this.#log.error('queue wake failed', err as Error)
        this.#armAt(this.#clock.now() + 1000)
      }
      await this.#settle(a)
    })().catch((err: unknown) => this.#log.error('queue wake failed', err as Error))
    this.#inflight.add(p)
    void p.finally(() => this.#inflight.delete(p))
    return p
  }

  #newId(req: EnqueueRequest, k: number, batch: string): QueueId {
    const txn = req.origin.txn
    const id = txn && SAFE_ID.test(txn) ? `${txn}.${k}` : `${batch}.${k}`
    return (this.#stmts.idExists.get(id) ? `${batch}.${k}` : id) as QueueId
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
      const s = this.#stmts
      const out: QueueItem[][] = reqs.map(() => [])
      const ready: number[] = []
      const checked = new Set<number>()
      const woke = new Set<number>()
      const waiting: number[] = []
      try {
        signal?.throwIfAborted()
        await this.#tx(() => {
          s.insertBody.run(
            body.id,
            todo.reduce((n, x) => n + x.groups.size, 0),
          )
          todo.forEach(({ req, groups, n }, r) => {
            const part = body.parts[r] as { at: number; size: number }
            // a held item (JMAP delayed send) is not leased before `holdUntil`; remove() before then cancels it
            const next = Math.max(now, req.holdUntil ?? now)
            const state = next <= now ? READY : WAITING
            const batch = randomUUID().toUpperCase()
            const items = out[n] as QueueItem[]
            let k = 0
            for (const g of groups.values()) {
              const destId = this.#destId(g.destination)
              const item: QueueItem = {
                id: this.#newId(req, ++k, batch),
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
              if (state === READY && !checked.has(destId)) {
                checked.add(destId)
                if (this.#idle(destId)) woke.add(destId)
              }
              s.insertItem.run(
                item.id,
                destId,
                state,
                next,
                item.priority,
                now,
                item.tenant,
                part.size,
                body.id,
                part.at,
                encodeData(dataOf(item)),
              )
              items.push(item)
              if (state === READY) ready.push(destId)
              else waiting.push(next)
            }
          })
        })
      } catch (err) {
        // a body without a row goes now rather than at the next sweep
        await (this.#blobs as BlobStore).delete(body.id as BlobId).catch(ignore)
        throw err
      }
      await this.#sync()
      for (const item of out.flat()) {
        this.#itemLog(item).info('queued', {
          class: item.destination.class,
          domain: item.destination.domain,
          rcpts: item.rcpts.length,
          size: item.size,
        })
      }
      this.#announce(ready)
      this.#notifyWoken(woke)
      if (waiting.length) this.#armAt(Math.min(...waiting))
      for (const [r, x] of todo.entries()) queued[r]?.publish(out[x.n] as QueueItem[])
      return out
    })
  }

  lease(destination: Destination, limit: number, leaseMs: number, signal?: Cancellable): Promise<readonly Lease[]> {
    return this.#call(signal, async () => {
      const now = this.#clock.now()
      const a = after()
      const s = this.#stmts
      if (now >= this.#expireAt) await this.#expire(now, a)
      const dest = s.destByKey.get(destKey(destination)) as { id: number; wait_next: number | null } | undefined
      const leases: Lease[] = []
      if (dest && limit > 0 && this.#suspendedUntil(destination, now) === undefined) {
        if (dest.wait_next !== null && dest.wait_next <= now) await this.#promote(now, a, dest.id)
        const expiresAt = now + leaseMs
        const token = randomBytes(9).toString('base64url')
        const rows = (await this.#tx(() =>
          s.lease.all(token, expiresAt, HOLDER, dest.id, limit),
        )) as unknown as ItemRow[]
        for (const row of rows) {
          const item = decodeItem(row)
          leases.push({ item, token: row.lease_token as string, expiresAt })
          this.#itemLog(item).debug(`leased for attempt ${item.attempts + 1}`, { expiresAt })
        }
        if (rows.length) {
          this.#armAt(expiresAt)
          this.#expireAt = Math.min(this.#expireAt, expiresAt)
        }
        a.announce.delete(dest.id)
      }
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
      const out: { destination: Destination; count: number; nextAt: number }[] = []
      const rows = this.#stmts.readyDests.all(now) as {
        data: string
        n_ready: number
        wait_next: number | null
        suspended: number
        until: number | null
      }[]
      const groups = new Map(
        (this.#stmts.suspendedGroups.all() as { key: string; until: number | null }[]).map((g) => [g.key, g]),
      )
      for (const r of rows) {
        const destination = JSON.parse(r.data) as Destination
        const held = latestUntil(
          [
            r.suspended ? { until: r.until } : undefined,
            ...suspendKeysOf(destination)
              .slice(1)
              .map((k) => groups.get(k)),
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
      const row = this.#stmts.bodyOf.get(id) as { body: string; body_at: number; size: number } | undefined
      if (!row) throw notFound()
      try {
        const start = NONCE_BYTES + row.body_at
        return await (this.#blobs as BlobStore).get(row.body as BlobId, { start, end: start + row.size }, signal)
      } catch (err) {
        // the item ended (and its body went) between the read and the open
        if (!this.#stmts.bodyOf.get(id)) throw notFound()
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
      const s = this.#stmts
      const a = after()
      const now = this.#clock.now()
      const at = nextAttemptAt ?? now
      let remaining = false
      let final: QueueItem | undefined
      await this.#tx(() => {
        const row = s.held.get(lease.item.id, lease.token) as ItemRow | undefined
        if (!row) throw this.#lost(lease)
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
        final = { ...held, rcpts, nextAttemptAt: at, attempts }
        if (!remaining) {
          s.deleteItem.run(row.seq)
          const gone = s.dropBody.get(row.body) as { id: string } | undefined
          if (gone) a.blobs.push(gone.id)
        } else {
          s.finish.run(at <= now ? READY : WAITING, at, attempts, encodeData(dataOf(final)), row.seq)
          if (at <= now) a.announce.add((s.destOfSeq.get(row.seq) as { dest_id: number }).dest_id)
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
      })
      // the outcome is recorded whether or not this sync completes: a failure here is the caller's to retry on
      // another path, so it is reported, not hidden
      await this.#settle(a)
      if (remaining && at > now) this.#armAt(at)
    })
  }

  release(lease: Lease): Promise<void> {
    return this.#call(undefined, async () => {
      const s = this.#stmts
      const destId = await this.#tx(() => {
        const row = s.held.get(lease.item.id, lease.token) as ItemRow | undefined
        if (!row) throw this.#lost(lease)
        s.release.run(row.seq)
        return (s.destOfSeq.get(row.seq) as { dest_id: number }).dest_id
      })
      this.#itemLog(lease.item).debug('lease released')
      this.#announce([destId])
    })
  }

  quarantine(id: QueueId, reason: string, signal?: Cancellable): Promise<void> {
    return this.#call(signal, async () => {
      const s = this.#stmts
      const a = after()
      await this.#tx(() => {
        const row = s.itemById.get(id) as ItemRow | undefined
        if (!row) throw queueError('QUEUE_NOT_FOUND', `queue item ${id} not found`)
        if (row.state === QUARANTINED) return
        const item = decodeItem(row)
        const quarantined = { ...item, quarantined: { reason, at: this.#clock.now() } }
        s.quarantine.run(encodeData(dataOf(quarantined)), row.seq)
        if (row.state === LEASED) this.#lostAttempt(item, item.attempts + 1, 'quarantined', a)
        this.#itemLog(item).warn(`quarantined: ${reason}`)
      })
      await this.#settle(a)
    })
  }

  get(id: QueueId, signal?: Cancellable): Promise<QueueItem | null> {
    return this.#call(signal, async () => {
      const row = this.#stmts.itemById.get(id) as ItemRow | undefined
      return row ? decodeItem(row) : null
    })
  }

  list(
    filter: QueueFilter,
    page: { readonly cursor?: string; readonly limit: number },
    signal?: Cancellable,
  ): Promise<{ readonly items: readonly QueueItem[]; readonly cursor: string | null }> {
    return this.#call(signal, async () => {
      const { where, params } = filterSql(filter, this.#clock.now(), this.#destIdsOf(filter))
      let after = ''
      if (page.cursor) {
        const [at, id] = JSON.parse(Buffer.from(page.cursor, 'base64url').toString()) as [number, string]
        after = 'AND (i.queued_at > ? OR (i.queued_at = ? AND i.id > ?))'
        params.push(at, at, id)
      }
      params.push(page.limit + 1)
      const rows = (this.#db as DatabaseSync)
        .prepare(
          `SELECT ${ITEM_COLUMNS} FROM items i JOIN dests d ON d.id = i.dest_id WHERE ${where} ${after}
             ORDER BY i.queued_at, i.id LIMIT ?`,
        )
        .all(...params) as unknown as ItemRow[]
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
      const { where, params } = filterSql(filter, now, this.#destIdsOf(filter))
      const quarantined = filter.state === 'quarantined' ? `OR i.state = ${QUARANTINED}` : ''
      const rows = (await this.#tx(() =>
        (this.#db as DatabaseSync)
          .prepare(
            `UPDATE items SET state = ${READY}, next_at = ?, data = json_remove(data, '$.quarantined')
             WHERE seq IN (SELECT i.seq FROM items i JOIN dests d ON d.id = i.dest_id
               WHERE ${where} AND ((i.state = ${WAITING} AND i.next_at > ?) ${quarantined}))
             RETURNING id, dest_id`,
          )
          .all(now, ...params, now),
      )) as { id: string; dest_id: number }[]
      for (const r of rows) this.#log.child({ queue_id: r.id as QueueId }).info('retry now')
      this.#announce(new Set(rows.map((r) => r.dest_id)))
      return rows.length
    })
  }

  remove(id: QueueId, signal?: Cancellable): Promise<boolean> {
    return this.#call(signal, async () => {
      const s = this.#stmts
      const a = after()
      const removed = await this.#tx(() => {
        const row = s.itemById.get(id) as ItemRow | undefined
        if (!row) return false
        const item = decodeItem(row)
        s.deleteItem.run(row.seq)
        const gone = s.dropBody.get(row.body) as { id: string } | undefined
        if (gone) a.blobs.push(gone.id)
        if (row.state === LEASED) this.#lostAttempt(item, item.attempts + 1, 'removed by admin', a)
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
      const s = this.#stmts
      const resume = until !== null && until <= this.#clock.now()
      const k = suspendKey(target)
      let dests: () => number[]
      if ('class' in target) {
        const domain = target.domain.toLowerCase()
        await this.#tx(() =>
          resume ? s.unsuspend.run(target.class, domain) : s.suspend.run(target.class, domain, until),
        )
        dests = () => (s.destsOf.all(target.class, domain) as { id: number }[]).map((r) => r.id)
      } else {
        const group = {
          key: k,
          campaign: 'campaign' in target ? target.campaign : null,
          pool: 'pool' in target ? target.pool : null,
        }
        await this.#tx(() =>
          resume ? s.unsuspendGroup.run(k) : s.suspendGroup.run(k, group.campaign, group.pool, until),
        )
        dests = () => this.#groupDests(group)
      }
      this.#log.info(resume ? `resumed ${k}` : `suspended ${k} until ${until ?? 'resumed'}`)
      if (resume) this.#announce(dests())
      else if (until !== null) this.#armAt(until)
    })
  }

  /** The `dests` rows a campaign or pool suspension of `key` holds. */
  #groupDests(g: { readonly key: string; readonly campaign: string | null; readonly pool: string | null }): number[] {
    const s = this.#stmts
    const rows = g.campaign !== null ? s.destsOfCampaign.all(g.campaign) : s.destsOfPool.all(g.pool)
    return (rows as { id: number; data: string }[])
      .filter((r) => suspendKeysOf(JSON.parse(r.data) as Destination).includes(g.key))
      .map((r) => r.id)
  }

  /** The id of `d`'s `dests` row, inserted when it has none; inside a write transaction. */
  #destId(d: Destination): number {
    const s = this.#stmts
    const key = destKey(d)
    const row = (s.destByKey.get(key) ??
      s.insertDest.get(key, d.class, d.domain, d.campaign ?? null, d.pool ?? null, JSON.stringify(d))) as { id: number }
    return row.id
  }

  suspension(target: SuspendTarget, signal?: Cancellable): Promise<{ readonly until: number | null } | null> {
    return this.#call(signal, async () => {
      const s = this.#stmts
      const row = (
        'class' in target
          ? s.suspendedOne.get(target.class, target.domain.toLowerCase())
          : s.suspendedGroup.get(suspendKey(target))
      ) as { until: number | null } | undefined
      return latestUntil([row], this.#clock.now()) === undefined
        ? null
        : { until: (row as { until: number | null }).until }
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
      const { where, params } = filterSql(filter, now, this.#destIdsOf(filter))
      const seqs = (this.#db as DatabaseSync)
        .prepare(
          `SELECT i.seq FROM items i JOIN dests d ON d.id = i.dest_id
           WHERE ${where} AND i.state IN (${READY}, ${WAITING})`,
        )
        .all(...params) as { seq: number }[]
      const s = this.#stmts
      const moved: { id: string; dest: number }[] = []
      // a batch per transaction, so a large move does not hold the write lock for long
      for (let k = 0; k < seqs.length; k += BATCH) {
        await this.#tx(() => {
          const ids = new Map<number, number | null>()
          for (const { seq } of seqs.slice(k, k + BATCH)) {
            // re-read in the transaction: another process may have leased or moved it since the select
            const row = s.queuedOf.get(seq) as
              | { id: string; dest_id: number; next_at: number; dest: string }
              | undefined
            if (!row) continue
            if (!ids.has(row.dest_id)) {
              const next = to(JSON.parse(row.dest) as Destination)
              const nextId = this.#destId(next)
              ids.set(row.dest_id, nextId === row.dest_id && !due ? null : nextId)
            }
            const dest = ids.get(row.dest_id) as number | null
            if (dest === null) continue
            const ready = due || row.next_at <= now
            s.moveItem.run(dest, ready ? READY : WAITING, due ? Math.min(row.next_at, now) : row.next_at, seq)
            moved.push({ id: row.id, dest })
          }
        })
      }
      await this.#sync()
      for (const m of moved) this.#log.child({ queue_id: m.id as QueueId }).info(what)
      this.#announce(new Set(moved.map((m) => m.dest)))
      return moved.length
    })
  }

  stats(signal?: Cancellable): Promise<QueueStats> {
    return this.#call(signal, async () => {
      const now = this.#clock.now()
      const a = after()
      if (await this.#due(now, a)) this.#armAt(now)
      await this.#settle(a)
      const rows = this.#stmts.statsByClass.all() as {
        class: TrafficClass
        ready: number
        deferred: number
        leased: number
        quarantined: number
        bytes: number
      }[]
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
      const oldest = (this.#stmts.oldest.get() as { at: number | null }).at
      return { items, bytes, byClass, oldest, byClassState }
    })
  }

  /** From the per-destination counters in `dests`: one row per destination is read, never an item. */
  async summary(
    by: QueueGroupBy,
    filter: QueueGroupFilter,
    page: { readonly cursor?: string; readonly limit: number; readonly categories?: boolean },
    signal?: Cancellable,
  ): Promise<{ readonly groups: readonly QueueGroup[]; readonly cursor: string | null }> {
    // a bad cursor is the caller's error: a RangeError, not a store failure
    const after = afterGroup(page.cursor)
    return this.#call(signal, async () => {
      const key = GROUP_SQL[by]
      const parts: string[] = []
      const params: SQLInputValue[] = []
      const where = (sql: string, v: SQLInputValue) => {
        parts.push(sql)
        params.push(v)
      }
      if (filter.class !== undefined) where('d.class = ?', filter.class)
      if (filter.domain !== undefined) where('lower(d.domain) = ?', filter.domain.toLowerCase())
      if (filter.tenant !== undefined) where(`${GROUP_SQL.tenant} = ?`, filter.tenant)
      if (filter.campaign !== undefined) where('d.campaign = ?', filter.campaign)
      if (filter.pool !== undefined) where('d.pool = ?', filter.pool)
      if (after?.key === null) parts.push(`${key} IS NOT NULL`)
      else if (after) where(`${key} > ?`, after.key)
      params.push(page.limit + 1)
      const rows = (this.#db as DatabaseSync)
        .prepare(
          `SELECT ${key} AS key, sum(d.n_ready) AS ready, sum(d.n_waiting) AS deferred, sum(d.n_leased) AS leased,
             sum(d.n_quarantined) AS quarantined, min(d.wait_next) AS next_at,
             min((SELECT min(queued_at) FROM items WHERE dest_id = d.id)) AS oldest
           FROM dests d WHERE ${parts.length ? parts.join(' AND ') : '1'}
           GROUP BY 1 ORDER BY 1 LIMIT ?`,
        )
        .all(...params) as {
        key: string | null
        ready: number
        deferred: number
        leased: number
        quarantined: number
        next_at: number | null
        oldest: number
      }[]
      const shown = rows.slice(0, page.limit)
      const categories = page.categories ? this.#categories(key, parts, params.slice(0, -1), shown) : null
      const groups = shown.map((r) => ({
        key: r.key,
        ready: r.ready,
        deferred: r.deferred,
        leased: r.leased,
        quarantined: r.quarantined,
        oldest: r.oldest,
        nextAttempt: r.next_at,
        ...(categories && { categories: categories.get(r.key) ?? {} }),
      }))
      return {
        groups,
        cursor: rows.length > page.limit ? groupCursor((groups.at(-1) as QueueGroup).key) : null,
      }
    })
  }

  /** The deferred recipients of the groups' waiting items by category: one pass over those items' JSON. */
  #categories(
    key: string,
    parts: readonly string[],
    params: readonly SQLInputValue[],
    groups: readonly { key: string | null }[],
  ): Map<string | null, Partial<Record<BounceCategory, number>>> {
    const named = groups.flatMap((g) => (g.key === null ? [] : [g.key]))
    const keys = [
      ...(named.length ? [`${key} IN (${named.map(() => '?').join(', ')})`] : []),
      ...(groups.some((g) => g.key === null) ? [`${key} IS NULL`] : []),
    ]
    const out = new Map<string | null, Partial<Record<BounceCategory, number>>>()
    if (keys.length === 0) return out
    const where = [...parts, `(${keys.join(' OR ')})`].join(' AND ')
    const rows = (this.#db as DatabaseSync)
      .prepare(
        `SELECT ${key} AS key, ${RCPT_CATEGORY} AS category, count(*) AS n
         FROM dests d JOIN items i ON i.dest_id = d.id, json_each(i.data, '$.rcpts') r
         WHERE i.state = ${WAITING} AND ${DEFERRED_RCPT} AND ${RCPT_CATEGORY} IS NOT NULL AND ${where}
         GROUP BY 1, 2`,
      )
      .all(...params, ...named) as { key: string | null; category: BounceCategory; n: number }[]
    for (const r of rows) out.set(r.key, { ...out.get(r.key), [r.category]: r.n })
    return out
  }

  onReady(listener: (destination: Destination) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Another process's `notify`: onReady for destination `target` (its id) when it has ready items. */
  hint(target: number | string): Promise<void> {
    return this.#call(undefined, async () => this.#announce([Number(target)]))
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#timer)
    this.#sweepAbort.abort()
    await this.opened.catch(ignore)
    await Promise.allSettled([...this.#inflight, this.#sweep])
    await this.#walSync.queued?.catch(ignore)
    await this.#walSync.running?.catch(ignore)
    await (await this.#wal?.catch(() => undefined))?.close()
    this.#listeners.clear()
    this.#db?.close()
    await this.#blobs?.close()
  }
}

function prepare(db: DatabaseSync) {
  const q = (sql: string): StatementSync => db.prepare(sql)
  const itemFrom = `SELECT ${ITEM_COLUMNS} FROM items i JOIN dests d ON d.id = i.dest_id`
  return {
    checkpoint: q('PRAGMA wal_checkpoint(PASSIVE)'),
    truncate: q('PRAGMA wal_checkpoint(TRUNCATE)'),
    counts: q(`SELECT sum(n_ready) AS ready, sum(n_waiting) AS waiting, sum(n_leased) AS leased,
      sum(n_quarantined) AS quarantined FROM dests`),
    holders: q(`SELECT DISTINCT lease_holder FROM items WHERE state = ${LEASED} AND lease_holder IS NOT NULL`),
    reclaim: q(`UPDATE items SET lease_expires = 0 WHERE state = ${LEASED} AND lease_holder = ?`),
    claimSweep: q(`INSERT INTO meta (key, value) VALUES ('sweep', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1
      WHERE value < ?2`),
    bodyRefs: q('SELECT refs FROM bodies WHERE id = ?'),
    insertBody: q('INSERT INTO bodies (id, refs) VALUES (?, ?)'),
    dropBody: q('DELETE FROM bodies WHERE id = ? AND refs <= 0 RETURNING id'),
    destByKey: q('SELECT id, wait_next FROM dests WHERE key = ?'),
    destById: q('SELECT data, n_ready FROM dests WHERE id = ?'),
    destsOf: q('SELECT id FROM dests WHERE class = ? AND domain = ?'),
    destsOfDomain: q('SELECT id FROM dests WHERE domain = ?'),
    destOfSeq: q('SELECT dest_id FROM items WHERE seq = ?'),
    insertDest: q(
      'INSERT INTO dests (key, class, domain, campaign, pool, data) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
    ),
    idExists: q('SELECT 1 FROM items WHERE id = ?'),
    insertItem:
      q(`INSERT INTO items (id, dest_id, state, next_at, priority, queued_at, attempts, tenant, size, body, body_at, data)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`),
    itemById: q(`${itemFrom} WHERE i.id = ?`),
    held: q(`${itemFrom} WHERE i.id = ? AND i.state = ${LEASED} AND i.lease_token = ?`),
    bodyOf: q('SELECT body, body_at, size FROM items WHERE id = ?'),
    expired: q(`${itemFrom} WHERE i.state = ${LEASED} AND i.lease_expires <= ? LIMIT ?`),
    expire: q(`UPDATE items SET state = ${READY}, next_at = ?, attempts = ?, lease_token = NULL, lease_expires = NULL,
      lease_holder = NULL WHERE seq = ? AND state = ${LEASED} AND lease_token = ?`),
    dueDests: q('SELECT id FROM dests WHERE wait_next <= ? LIMIT ?'),
    promote: q(`UPDATE items SET state = ${READY} WHERE seq IN (SELECT seq FROM items
      WHERE dest_id = ? AND state = ${WAITING} AND next_at <= ? ORDER BY next_at LIMIT ?)`),
    endSuspensions: q('DELETE FROM suspended WHERE until IS NOT NULL AND until <= ? RETURNING class, domain'),
    endGroupSuspensions: q(
      'DELETE FROM suspended_groups WHERE until IS NOT NULL AND until <= ? RETURNING key, campaign, pool',
    ),
    suspendedGroup: q('SELECT until FROM suspended_groups WHERE key = ?'),
    suspendedGroups: q('SELECT key, until FROM suspended_groups'),
    suspendGroup: q('INSERT OR REPLACE INTO suspended_groups (key, campaign, pool, until) VALUES (?, ?, ?, ?)'),
    unsuspendGroup: q('DELETE FROM suspended_groups WHERE key = ?'),
    destsOfCampaign: q('SELECT id, data FROM dests WHERE campaign = ?'),
    destsOfPool: q('SELECT id, data FROM dests WHERE pool = ?'),
    destsMatching: q(`SELECT id FROM dests WHERE (?1 IS NULL OR domain = ?1) AND (?2 IS NULL OR campaign = ?2)
      AND (?3 IS NULL OR pool = ?3)`),
    queuedOf: q(`SELECT i.seq, i.id, i.dest_id, i.next_at, d.data AS dest FROM items i JOIN dests d ON d.id = i.dest_id
      WHERE i.seq = ? AND i.state IN (${READY}, ${WAITING})`),
    moveItem: q('UPDATE items SET dest_id = ?, state = ?, next_at = ? WHERE seq = ?'),
    suspendedOne: q('SELECT until FROM suspended WHERE class = ? AND domain = ?'),
    suspend: q('INSERT OR REPLACE INTO suspended (class, domain, until) VALUES (?, ?, ?)'),
    unsuspend: q('DELETE FROM suspended WHERE class = ? AND domain = ?'),
    // the aggregate min() skips NULLs; the multi-argument min() would be NULL when any part has nothing due
    nextDue: q(`SELECT min(at) AS at FROM (
        SELECT min(wait_next) AS at FROM dests WHERE wait_next IS NOT NULL
        UNION ALL SELECT min(lease_expires) FROM items WHERE state = ${LEASED}
        UNION ALL SELECT min(until) FROM suspended WHERE until IS NOT NULL
        UNION ALL SELECT min(until) FROM suspended_groups WHERE until IS NOT NULL
      )`),
    lease: q(`UPDATE items SET state = ${LEASED}, lease_token = ?1 || '.' || seq, lease_expires = ?2, lease_holder = ?3
      WHERE seq IN (SELECT seq FROM items WHERE dest_id = ?4 AND state = ${READY}
        ORDER BY priority DESC, queued_at, id LIMIT ?5)
      RETURNING seq, id, state, next_at, priority, queued_at, attempts, lease_token, tenant, size, body, data,
        (SELECT data FROM dests WHERE id = dest_id) AS dest`),
    finish: q(`UPDATE items SET state = ?, next_at = ?, attempts = ?, data = ?, lease_token = NULL,
      lease_expires = NULL, lease_holder = NULL WHERE seq = ?`),
    release: q(`UPDATE items SET state = ${READY}, lease_token = NULL, lease_expires = NULL, lease_holder = NULL
      WHERE seq = ?`),
    quarantine: q(`UPDATE items SET state = ${QUARANTINED}, data = ?, lease_token = NULL, lease_expires = NULL,
      lease_holder = NULL WHERE seq = ?`),
    deleteItem: q('DELETE FROM items WHERE seq = ?'),
    readyDests: q(`SELECT d.data, d.n_ready, d.wait_next, s.class IS NOT NULL AND (s.until IS NULL OR s.until > ?)
        AS suspended, s.until
      FROM dests d LEFT JOIN suspended s ON s.class = d.class AND s.domain = d.domain
      WHERE d.n_ready > 0 OR d.n_waiting > 0`),
    statsByClass: q(`SELECT class, sum(n_ready) AS ready, sum(n_waiting) AS deferred, sum(n_leased) AS leased,
      sum(n_quarantined) AS quarantined, sum(bytes) AS bytes FROM dests GROUP BY class`),
    oldest: q('SELECT min(queued_at) AS at FROM items'),
  }
}

export function createSqliteQueueStore(options: SqliteQueueStoreOptions): SqliteQueueStore {
  return new SqliteQueueStore(options)
}
