import { randomBytes, randomUUID } from 'node:crypto'
import { type FSWatcher, type Stats, watch } from 'node:fs'
import fsp, { type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Cancellable, type Clock, createLogger, HarakaError, type Logger, type QueueId } from '#core'
import {
  bounceDestination,
  checkBounceReason,
  type Destination,
  type EnqueueRequest,
  type QueueItem,
  type QueueRecipient,
  queuedDestination,
  type TrafficClass,
  withPool,
} from './item.ts'
import {
  type QueueGroup,
  type QueueGroupBy,
  type QueueGroupFilter,
  type QueueState,
  type SuspendTarget,
  suspendKey,
  suspendKeysOf,
} from './store.ts'
import { afterItem, deferredCategories, groupKey, groupMatches, itemCursor, summarize } from './summary.ts'
import type { AttemptEnd } from './outbound.ts'
import { queuedEvents } from './events.ts'
import {
  ADMIN_SUFFIX,
  CorruptFileError,
  decodeNative,
  decodeV3,
  ERROR_PREFIX,
  encodeHeader,
  encodeNative,
  type FileState,
  formatNative,
  formatTmp,
  isSafeId,
  type NativeName,
  type ParsedName,
  parseName,
  type StoredItem,
  SUSPEND_FILE,
  TMP_PREFIX,
  tmpPid,
} from './qfile.ts'
import type { Lease, QueueErrorCode, QueueFilter, QueueStats, QueueStore, V3QueueFileName } from './store.ts'

export interface FsQueueStoreOptions {
  readonly dir: string
  /** Names this host's temp files, so a restart removes only those of its own dead processes. Default: os.hostname(). */
  readonly host?: string
  readonly clock?: Clock
  /** Lines about one item carry its `queue_id`; others carry the scope of the logger passed in (`worker:3`). */
  readonly log?: Logger
  /** fsync each new file and the directory before `enqueue`, `complete` and `defer` resolve. Default true. */
  readonly fsync?: boolean
  /** The terminal events of each attempt (decisions-needed #18), after their outcome is durable. */
  readonly onAttemptEnd?: (item: QueueItem, end: AttemptEnd) => void
  /** How long a holder may take to rewrite a file before another process treats its attempt as lost. Default 5 min. */
  readonly commitMs?: number
  /** Watch the directory for changes by other processes. Default true. */
  readonly watch?: boolean
  /**
   * This process is the only one using the directory (`nodes=0`): leases are held in memory with no rename, so a
   * delivery costs one unlink and a directory fsync. After a crash a leased item is simply ready again; no `deferred`
   * is reported for the lost attempt, as nothing that counted it survives the crash either. A `remove` or `quarantine`
   * of an item under delivery answers at once and is made when the attempt ends (complete, defer, release or expiry),
   * to the recipients it left undelivered: its holder records what it already delivered. Default false.
   */
  readonly exclusive?: boolean
  /**
   * The workers of `smtp.ini nodes > 0` split the queue: an item's file lives in `p<n>/`, n = `partitionOf(id,
   * count)`, and this store leases, announces and expires only the items of `p<index>/`, the one directory it watches,
   * so no worker wakes for another's changes. An enqueue is made durable in this store's directory (one directory
   * fsync for all its enqueues), then each other partition's item moves to its owner's directory. Leases are held in
   * memory as with `exclusive`, and so is a `remove` or `quarantine` of an item under delivery: only the owner knows
   * them, so an admin change (`remove`, `quarantine`, `retryNow`, `rebind`, `bounceMatching`) of another partition's
   * items is made by its owner (`admin`).
   * The store reads and keeps only its own items. Reads (`get`, `list`, `stats`, `summary`) also read the other
   * directories, each call anew, and there a leased item looks ready. A scan moves the other partitions' items in its
   * directory (another worker count, a move cut short) to theirs by name, unread, and its own items from the
   * directories no worker owns (the queue directory, `p<n>/` beyond `count`) into its own.
   */
  readonly partition?: { readonly index: number; readonly count: number }
  /**
   * With `partition`: runs an admin change in the worker owning partition `n` (its `applyAdmin`), and resolves with its
   * result. The server sends it over IPC through the supervisor (`createQueueAdminBridge`). Without it such a change
   * fails.
   */
  readonly admin?: (n: number, op: QueueAdminOp, args: readonly unknown[]) => Promise<unknown>
  /** Full rescan interval that heals missed watch events; 0 = never. Default 30 s. */
  readonly rescanMs?: number
  /** Temp files older than this are removed at open whoever wrote them. Default 1 hour. */
  readonly tmpMaxAgeMs?: number
}

interface Entry {
  file: string
  fmt: 3 | 4
  rev: number
  state: FileState
  next: number
  attempts: number
  expires: number
  token: string
  item: StoredItem
  bodyOffset: number
  /** onReady has fired for the item's current ready time. */
  announced: boolean
  /** Bumped each time the entry enters its destination's lease index; older slots are stale. */
  seq: number
}

type Patch = Partial<Omit<NativeName, 'id'>>

/** A `remove` or `quarantine` waiting for the attempt in flight to record its outcome. */
type AfterAttempt = { readonly op: 'remove' } | { readonly op: 'quarantine'; readonly reason: string }

/** The change an `.admin` marker holds; null when it holds none. */
function markerChange(text: string): AfterAttempt | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const m = v as Partial<{ op: unknown; reason: unknown }> | null
  if (m?.op === 'remove') return { op: 'remove' }
  if (m?.op === 'quarantine' && typeof m.reason === 'string') return { op: 'quarantine', reason: m.reason }
  return null
}

/** What one partition did in a fan-out admin change: its count, or why it failed. */
export type PartitionResult =
  | { readonly partition: number; readonly count: number }
  | { readonly partition: number; readonly error: string }

/**
 * A fan-out admin change (`retryNow`, `rebind`, `bounceMatching`) that failed in some partition. The others, this
 * store's own share included, made their change: `partitions` says which.
 */
export class QueuePartitionsError extends HarakaError<QueueErrorCode> {
  readonly partitions: readonly PartitionResult[]

  constructor(op: QueueAdminOp, partitions: readonly PartitionResult[], temporary: boolean) {
    const each = partitions.map((p) =>
      'error' in p ? `partition ${p.partition} failed: ${p.error}` : `partition ${p.partition}: ${p.count} applied`,
    )
    super('QUEUE_IO', `queue ${op}: ${each.join('; ')}`, { temporary })
    this.partitions = partitions
  }
}

const HEADER_READ = 64 * 1024
const WRITE_CHUNK = 64 * 1024
const BATCH_REFRESH_MAX = 64
// FSEvents reports after about 50 ms; a slower probe means a loaded machine or a watch that reports nothing
const WATCH_START_MS = 1000

const queueError = (code: QueueErrorCode, message: string, cause?: unknown, temporary = false) =>
  new HarakaError<QueueErrorCode>(code, message, { cause, temporary })
const io = (err: unknown) => queueError('QUEUE_IO', `queue: ${(err as Error).message}`, err, true)
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code
/** For best-effort cleanup on a path that already reports an error. */
const ignore = () => {}
const systemClock: Clock = { now: () => Date.now(), monotonic: () => performance.now() }
const destKey = (d: Destination) =>
  `${d.class}|${d.domain.toLowerCase()}|${d.transport}|${d.relay ? `${d.relay.host}:${d.relay.port}` : ''}|${d.bounce ?? ''}|${d.tenant ?? ''}|${d.campaign ?? ''}|${d.pool ?? ''}`
const pendingRcpt = (r: QueueRecipient) => r.status === 'pending' || r.status === 'deferred'
const token = () => randomBytes(9).toString('base64url').replace(/[_-]/g, 'x')
const escapeHost = (host: string) => host.replace(/\\/g, '\\057').replace(/:/g, '\\072').replace(/_/g, '\\137')
const PART_DIR = /^p\d+$/
/** Files are named relative to the queue directory: `<name>` or `p<n>/<name>`. */
const dirOf = (file: string) => file.slice(0, file.lastIndexOf('/') + 1)
const baseOf = (file: string) => file.slice(file.lastIndexOf('/') + 1)
/** The admin changes a partitioned store hands to the worker owning the items (`FsQueueStoreOptions.admin`). */
export type QueueAdminOp = 'remove' | 'quarantine' | 'retryNow' | 'rebind' | 'bounceMatching'

/** The partition of `count` an item id belongs to (FNV-1a), stable across processes and restarts. */
export function partitionOf(id: string, count: number): number {
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193)
  return (h >>> 0) % count
}

const idOf = (parsed: ParsedName): QueueId => (parsed.kind === 'native' ? parsed.name.id : parsed.id)

const leaseOrder = (a: Entry, b: Entry) =>
  b.item.priority - a.item.priority || a.item.queuedAt - b.item.queuedAt || cmp(a.item.id, b.item.id)

/** One entry in a destination's lease index; stale once the entry is indexed again (`seq`) or gone. */
interface Slot {
  readonly e: Entry
  readonly seq: number
  /** the entry's ready time when it was indexed */
  readonly next: number
}

/** A binary heap: `before(a, b)` when `a` comes out first. */
export class Heap<T> {
  readonly #a: T[] = []
  readonly before: (a: T, b: T) => boolean

  constructor(before: (a: T, b: T) => boolean) {
    this.before = before
  }

  get size(): number {
    return this.#a.length
  }

  peek(): T | undefined {
    return this.#a[0]
  }

  push(x: T): void {
    const a = this.#a
    a.push(x)
    for (let i = a.length - 1; i > 0; ) {
      const p = (i - 1) >> 1
      if (!this.before(a[i] as T, a[p] as T)) break
      ;[a[i], a[p]] = [a[p] as T, a[i] as T]
      i = p
    }
  }

  pop(): T | undefined {
    const a = this.#a
    const top = a[0]
    const last = a.pop() as T
    if (a.length === 0) return top
    a[0] = last
    for (let i = 0; ; ) {
      const l = 2 * i + 1
      let m = i
      if (l < a.length && this.before(a[l] as T, a[m] as T)) m = l
      if (l + 1 < a.length && this.before(a[l + 1] as T, a[m] as T)) m = l + 1
      if (m === i) break
      ;[a[i], a[m]] = [a[m] as T, a[i] as T]
      i = m
    }
    return top
  }

  clear(): void {
    this.#a.length = 0
  }
}

const leaseFirst = (a: Slot, b: Slot) => leaseOrder(a.e, b.e) < 0
const dueFirst = (a: Slot, b: Slot) => a.next < b.next

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return codeOf(err) === 'EPERM'
  }
}

async function readHeader(handle: FileHandle, size: number): Promise<{ json: string; offset: number }> {
  if (size < 4) throw new CorruptFileError(`queue file of ${size} bytes`)
  const first = Buffer.alloc(Math.min(size, HEADER_READ))
  await readFully(handle, first, 0)
  const len = first.readUInt32BE(0)
  if (4 + len > size) throw new CorruptFileError(`header length ${len} beyond the file end`)
  let header = first.subarray(4, 4 + len)
  if (4 + len > first.length) {
    header = Buffer.alloc(len)
    await readFully(handle, header, 4)
  }
  return { json: header.toString('utf8'), offset: 4 + len }
}

async function readFully(handle: FileHandle, buf: Buffer, position: number): Promise<void> {
  let done = 0
  while (done < buf.length) {
    const { bytesRead } = await handle.read(buf, done, buf.length - done, position + done)
    // only a file truncated between fstat and read reaches this
    /* node:coverage ignore next 1 */
    if (bytesRead === 0) throw new CorruptFileError('unexpected end of queue file')
    done += bytesRead
  }
}

/**
 * The filesystem queue store (00 §3.2.7). One file per item; the file name holds its state, and every state change
 * claims the item by renaming the exact name it read, so several worker processes can share one directory. Reads a v3
 * queue directory in place (01 §10 C4). The package README has the on-disk format.
 */
export class FsQueueStore implements QueueStore {
  readonly name = 'fs'
  /** Resolves once the directory is indexed; every method waits for it. */
  readonly opened: Promise<void>
  readonly #dir: string
  readonly #dirPrefix: string
  readonly #hostTag: string
  readonly #clock: Clock
  readonly #log: Logger
  readonly #fsync: boolean
  readonly #exclusive: boolean
  readonly #partition: { readonly index: number; readonly count: number } | undefined
  /** The directory of this store's items: `p<index>/` when partitioned, else the queue directory (''). */
  readonly #home: string
  readonly #onAttemptEnd: ((item: QueueItem, end: AttemptEnd) => void) | undefined
  readonly #commitMs: number
  readonly #tmpMaxAgeMs: number
  readonly #admin: FsQueueStoreOptions['admin']
  readonly #nonce = token()
  readonly #entries = new Map<QueueId, Entry>()
  readonly #locks = new Map<QueueId, Promise<unknown>>()
  /** Admin changes asked for during an attempt this store holds in memory, made when the attempt ends. */
  readonly #afterAttempt = new Map<QueueId, AfterAttempt>()
  readonly #listeners = new Set<(destination: Destination) => void>()
  readonly #suspended = new Map<string, number | null>()
  /** Names this instance renamed away or removed, so their watch events are not taken for another process. */
  readonly #gone = new Set<string>()
  /** Names this instance created by rename, likewise: their watch events need no refresh. */
  readonly #mine = new Set<string>()
  /** The entries of each destination, so a lease looks only at its own queue. */
  readonly #byDest = new Map<string, Set<Entry>>()
  /** Per destination: ready entries by lease order, and those not yet due by time. */
  readonly #leaseIndex = new Map<string, { readonly ready: Heap<Slot>; readonly later: Heap<Slot> }>()
  /** The earliest lease or commit deadline known; sweeps before it have nothing to do. */
  #expiryAt = Number.POSITIVE_INFINITY
  readonly #warned = new Set<string>()
  #tmpCounter = 0
  #timer: NodeJS.Timeout | undefined
  #timerAt = Number.POSITIVE_INFINITY
  #rescan: NodeJS.Timeout | undefined
  #watchers: FSWatcher[] = []
  #changed = new Set<string>()
  #changedTimer: NodeJS.Timeout | undefined
  /** Refresh batches under way, which close() waits for. */
  readonly #refreshing = new Set<Promise<void>>()
  #scanning: Promise<void> | undefined
  #scanAgain = false
  readonly #dirSync = new Map<string, { running?: Promise<void>; queued?: Promise<void> }>()
  #closed = false
  /**
   * Until the first scan ends, watch events only mark the scan stale (it runs once more): a refresh during it could
   * load a file the scan is resolving, and a late refresh of a change made before open races the store's own recovery.
   */
  #indexed = false
  #suspendGen = 0

  constructor(options: FsQueueStoreOptions) {
    this.#dir = path.resolve(options.dir)
    this.#dirPrefix = `${this.#dir}${path.sep}`
    this.#hostTag = escapeHost(options.host ?? os.hostname())
    this.#clock = options.clock ?? systemClock
    this.#log = (options.log ?? createLogger({ sinks: [] }, { scope: 'boot' })).child({ origin: 'queue' })
    this.#fsync = options.fsync ?? true
    this.#exclusive = options.exclusive ?? false
    this.#partition = options.partition
    this.#home = options.partition ? `p${options.partition.index}/` : ''
    this.#onAttemptEnd = options.onAttemptEnd
    this.#commitMs = options.commitMs ?? 300_000
    this.#tmpMaxAgeMs = options.tmpMaxAgeMs ?? 3_600_000
    this.#admin = options.admin
    this.opened = this.#open(options.watch ?? true, options.rescanMs ?? 30_000)
    // Callers see an open failure on their first call; this keeps it from also being an unhandled rejection.
    this.opened.catch(ignore)
  }

  // ---------------------------------------------------------------------------------------------- open and index

  async #open(watch: boolean, rescanMs: number): Promise<void> {
    try {
      await fsp.mkdir(this.#dir, { recursive: true })
      // every partition's directory, so an enqueue for a worker not started yet has somewhere to go
      if (this.#partition) {
        for (let i = 0; i < this.#partition.count; i++)
          await fsp.mkdir(path.join(this.#dir, `p${i}`), { recursive: true })
        await this.#syncDir('')
      }
      for (const dir of await this.#dirs()) await this.#cleanTmp(dir)
      // watching before the scan: a change made during the scan is then seen by one of them
      if (watch) await this.#watch()
      await this.#loadSuspended()
      await this.#scan()
      if (this.#changed.size) {
        this.#changed.clear()
        await this.#scan()
      }
      // before anything is leased: a change accepted during an attempt the previous run did not live to end
      await this.#recoverAfterAttempt()
    } catch (err) {
      throw err instanceof HarakaError ? err : io(err)
    }
    // closed while indexing: no timer may outlive close()
    if (this.#closed) return
    this.#indexed = true
    if (this.#changed.size) this.#changedTimer = setTimeout(() => this.#refreshChanged(), 5)
    if (rescanMs > 0) {
      this.#rescan = setInterval(() => this.#requestScan(), rescanMs)
      this.#rescan.unref()
    }
    const counts = { ready: 0, deferred: 0, leased: 0, quarantined: 0 }
    for (const e of this.#entries.values()) counts[this.#stateOf(e, this.#clock.now())]++
    this.#log.info(`opened ${this.#dir}`, counts)
    this.#wake()
  }

  /**
   * The directories this store reads: its own, and those no running store owns, where it may find its items (the queue
   * directory of a partitioned store, each `p<n>/` beyond its `count`).
   */
  async #dirs(): Promise<string[]> {
    const count = this.#partition?.count ?? 0
    const dirs = this.#partition ? [this.#home, ''] : ['']
    for (const name of await fsp.readdir(this.#dir))
      if (PART_DIR.test(name) && Number(name.slice(1)) >= count) dirs.push(`${name}/`)
    return dirs
  }

  /** The directories of the other partitions' items, read by admin calls: every directory but this store's own. */
  async #otherDirs(): Promise<string[]> {
    if (!this.#partition) return []
    const dirs = ['']
    for (const name of await fsp.readdir(this.#dir))
      if (PART_DIR.test(name) && `${name}/` !== this.#home) dirs.push(`${name}/`)
    return dirs
  }

  async #cleanTmp(dir: string): Promise<void> {
    const now = this.#clock.now()
    for (const name of await fsp.readdir(path.join(this.#dir, dir))) {
      if (!name.startsWith(TMP_PREFIX)) continue
      const file = dir + name
      const pid = tmpPid(name)
      const ours = name.includes(`_${this.#hostTag}`) || name.endsWith(this.#hostTag)
      let stale = ours && pid !== null && !pidAlive(pid)
      if (!stale) {
        const st = await this.#statOrNull(file)
        stale = st !== null && now - st.mtimeMs > this.#tmpMaxAgeMs
      }
      if (!stale) continue
      this.#log.warn(`removing left-over temp file ${file}`)
      await this.#unlinkQuiet(file)
    }
  }

  async #statOrNull(file: string): Promise<Stats | null> {
    try {
      return await fsp.stat(path.join(this.#dir, file))
    } catch {
      return null
    }
  }

  get #watching(): boolean {
    return this.#watchers.length > 0
  }

  /**
   * Marks a name this instance is about to create or remove in its watched directory. `#gone` and `#mine` serve only
   * the watch, which nothing else trims: a name with no event to come would stay forever.
   */
  #expect(set: Set<string>, file: string): void {
    if (this.#watching && dirOf(file) === this.#home) set.add(file)
  }

  /** The directory `id`'s file belongs in. */
  #homeOf(id: QueueId): string {
    return this.#partition ? `p${partitionOf(id, this.#partition.count)}/` : ''
  }

  async #unlinkQuiet(file: string): Promise<void> {
    this.#expect(this.#gone, file)
    await fsp.unlink(path.join(this.#dir, file)).catch((err) => {
      if (codeOf(err) !== 'ENOENT') throw err
    })
  }

  /** This store's share of the queue: every item unless partitioned. */
  #owns(id: QueueId): boolean {
    return this.#partition === undefined || partitionOf(id, this.#partition.count) === this.#partition.index
  }

  /** One scan at a time; a request during a scan runs one more after it. */
  #scan(): Promise<void> {
    if (this.#scanning) {
      this.#scanAgain = true
      return this.#scanning
    }
    this.#scanning = (async () => {
      try {
        do {
          this.#scanAgain = false
          await this.#scanOnce()
        } while (this.#scanAgain)
      } finally {
        this.#scanning = undefined
      }
    })()
    return this.#scanning
  }

  #failed(what: string): (err: unknown) => void {
    return (err) => this.#log.error(`${what} failed`, err as Error)
  }

  #requestScan(): void {
    if (this.#closed) return
    this.#scan()
      .then(() => this.#wake())
      .catch(this.#failed('queue scan'))
  }

  /** Indexes this store's items in `#dirs`, each read once per revision, and moves foreign ones out of its directory. */
  async #scanOnce(): Promise<void> {
    const dirs = await this.#dirs()
    const before = new Map([...this.#entries].map(([id, e]) => [id, e.file]))
    const best = new Map<QueueId, { file: string; parsed: ParsedName; rev: number }>()
    for (const dir of dirs) {
      for (const name of await fsp.readdir(path.join(this.#dir, dir))) {
        if (name.startsWith(TMP_PREFIX) || name.startsWith(ERROR_PREFIX) || name === SUSPEND_FILE) continue
        if (name.endsWith(ADMIN_SUFFIX)) continue
        if (dir === '' && PART_DIR.test(name)) continue
        const file = dir + name
        const parsed = parseName(name)
        if (!parsed) {
          if (!this.#warned.has(file)) this.#log.warn(`unrecognised file in queue directory: ${file}`)
          this.#warned.add(file)
          continue
        }
        const id = idOf(parsed)
        if (!this.#owns(id)) {
          // its owner reads only its own directory and those no store owns; the name alone says which that is
          if (dir === this.#home) await this.#rehome(file, parsed, this.#homeOf(id))
          continue
        }
        const rev = parsed.kind === 'native' ? parsed.name.rev : 0
        const prev = best.get(id)
        if (prev && prev.rev >= rev) {
          // A commit that died between its final rename and removing its claim leaves the older revision behind.
          if (prev.rev > rev) await this.#unlinkQuiet(file)
          continue
        }
        if (prev) await this.#unlinkQuiet(prev.file)
        best.set(id, { file, parsed, rev })
      }
    }
    for (const [id, found] of best) {
      const current = this.#entries.get(id)
      // Changed by this instance while the scan ran: the in-memory entry is newer than the listing.
      if (current && current.file !== found.file && current.file !== before.get(id)) continue
      let file = found.file
      if (dirOf(file) !== this.#home && !this.#locks.has(id))
        file = (await this.#rehome(file, found.parsed, this.#home)) ?? file
      if (current?.file === file) continue
      const known = current?.file
      const entry = await this.#load(file, found.parsed, current)
      if (entry && this.#entries.get(id)?.file === known) this.#put(id, entry)
    }
    const read = new Set(dirs)
    for (const [id, file] of before) {
      if (read.has(dirOf(file)) && !best.has(id) && this.#entries.get(id)?.file === file) this.#remove(id)
    }
  }

  /**
   * Moves an item into its directory `home`: its new name, or null when it stays where it is. A lease or commit still
   * running stays, as its holder may be a process of before a restart; it moves once it ends or expires.
   */
  async #rehome(file: string, parsed: ParsedName, home: string): Promise<string | null> {
    if (parsed.kind === 'native' && parsed.name.state !== 'R' && parsed.name.state !== 'Q') {
      if (parsed.name.expires > this.#clock.now()) return null
    }
    const to = home + baseOf(file)
    this.#expect(this.#mine, to)
    try {
      await fsp.rename(path.join(this.#dir, file), path.join(this.#dir, to))
    } catch (err) {
      this.#mine.delete(to)
      if (codeOf(err) !== 'ENOENT') throw err
      return null
    }
    return to
  }

  /**
   * Reads an entry for `file`, reusing `known`'s content when only the name fields changed. `foreign`: another
   * partition's file, read for an admin call; its owner deals with it if unreadable.
   */
  async #load(file: string, parsed: ParsedName, known: Entry | undefined, foreign = false): Promise<Entry | null> {
    const fields: Omit<Entry, 'item' | 'bodyOffset' | 'announced' | 'seq'> =
      parsed.kind === 'native'
        ? {
            file,
            fmt: parsed.name.fmt,
            rev: parsed.name.rev,
            state: parsed.name.state,
            next: parsed.name.nextAttempt,
            attempts: parsed.name.attempts,
            expires: parsed.name.expires,
            token: parsed.name.token,
          }
        : {
            file,
            fmt: 3,
            rev: 0,
            state: 'R',
            next: parsed.name.nextAttempt,
            attempts: parsed.name.attempts,
            expires: 0,
            token: '-',
          }
    if (known && known.rev === fields.rev && known.fmt === fields.fmt) {
      return { ...fields, item: known.item, bodyOffset: known.bodyOffset, announced: false, seq: 0 }
    }
    const id = parsed.kind === 'native' ? parsed.name.id : parsed.id
    let handle: FileHandle
    try {
      handle = await fsp.open(path.join(this.#dir, file), 'r')
    } catch (err) {
      if (codeOf(err) !== 'ENOENT')
        this.#log.error(`cannot open queue file ${file}, skipped: ${(err as Error).message}`)
      return null
    }
    try {
      const stat = await handle.stat()
      // an empty directory reports size 0 on some filesystems and would pass for a corrupt file
      if (!stat.isFile()) throw new Error('not a regular file')
      const { size } = stat
      const { json, offset } = await readHeader(handle, size)
      const item =
        fields.fmt === 4
          ? decodeNative(json, size - offset)
          : decodeV3(json, size - offset, id, (parsed as { name: V3QueueFileName }).name)
      if (item.id !== id) throw new CorruptFileError(`file holds item ${item.id}`)
      return { ...fields, item, bodyOffset: offset, announced: false, seq: 0 }
    } catch (err) {
      if (foreign) return null
      if (!(err instanceof CorruptFileError) && !(err instanceof SyntaxError)) {
        this.#log.error(`cannot read queue file ${file}, skipped: ${(err as Error).message}`)
        return null
      }
      const moved = `${dirOf(file)}${ERROR_PREFIX}${baseOf(file)}`
      this.#log.error(`unreadable queue file ${file}, moved to ${moved}: ${err.message}`)
      await fsp.rename(path.join(this.#dir, file), path.join(this.#dir, moved)).catch(ignore)
      return null
    } finally {
      await handle.close()
    }
  }

  /**
   * Watches this store's directory; a partitioned store also watches the queue directory, for the suspensions file
   * only (a watch is not recursive, so no item change there wakes it).
   */
  async #watch(): Promise<void> {
    await Promise.all(this.#partition ? [this.#watchDir(this.#home), this.#watchDir('')] : [this.#watchDir('')])
  }

  /**
   * Starts a directory watch and waits until it reports a probe file. macOS (libuv FSEvents) starts a watch
   * asynchronously and misses changes made before then; a watch that stays silent leaves the rescans to heal.
   */
  async #watchDir(dir: string): Promise<void> {
    if (this.#closed) return
    const probe = this.#tmpName()
    const live = Promise.withResolvers<void>()
    const suspensionsOnly = dir !== this.#home
    try {
      const watcher = watch(path.join(this.#dir, dir), (_event, name) => {
        if (name === probe) live.resolve()
        else if (!suspensionsOnly || name === SUSPEND_FILE) this.#onChange(dir, name)
      })
      this.#watchers.push(watcher)
      watcher.on('error', (err) => this.#watchFailed(err))
    } catch (err) {
      this.#watchFailed(err as Error)
      return
    }
    const file = path.join(this.#dir, dir, probe)
    const deadline = Date.now() + WATCH_START_MS
    let seen = false
    void live.promise.then(() => {
      seen = true
    })
    // the probe is rewritten: a write before the watch is live goes unreported
    while (!seen && !this.#closed && Date.now() < deadline) {
      await fsp.writeFile(file, '')
      await Promise.race([live.promise, sleep(25)])
    }
    if (!seen && !this.#closed)
      this.#log.warn(
        `the watch of ${path.join(this.#dir, dir)} reported nothing in ${WATCH_START_MS} ms, relying on rescans`,
      )
    await fsp.unlink(file)
  }

  #watchFailed(err: Error): void {
    this.#log.warn(`cannot watch ${this.#dir}, relying on rescans: ${err.message}`)
    for (const w of this.#watchers) w.close()
    this.#watchers = []
  }

  /** A watch event in `dir`: changes this instance made are known; others are refreshed in a short batch. */
  #onChange(dir: string, name: string | null): void {
    if (this.#closed) return
    if (name === null) {
      this.#requestScan()
      return
    }
    if (name.startsWith(TMP_PREFIX) || name.startsWith(ERROR_PREFIX)) return
    const file = dir + name
    if (this.#gone.delete(file) || this.#mine.delete(file)) return
    if (name !== SUSPEND_FILE) {
      const parsed = parseName(name)
      if (!parsed || !this.#owns(idOf(parsed))) return
    }
    this.#refreshSoon(file)
  }

  /**
   * Another process changed `file` first. With a watch its new name arrives as an event, so only the old name is
   * re-read (unpartitioned stores race for every new item; a full scan per lost race made the cost grow with the
   * queue). Without one, a scan finds the new name.
   */
  #lostClaim(file: string): void {
    if (this.#watching) this.#refreshSoon(file)
    else this.#requestScan()
  }

  /** Re-reads `file` in the next short batch. */
  #refreshSoon(file: string): void {
    // a claim lost by an operation close() waits for would arm a refresh to run after close()
    if (this.#closed) return
    this.#changed.add(file)
    if (this.#indexed) this.#changedTimer ??= setTimeout(() => this.#refreshChanged(), 5)
  }

  #refreshChanged(): void {
    this.#changedTimer = undefined
    const files = [...this.#changed]
    this.#changed.clear()
    if (this.#gone.size > 10_000) this.#gone.clear()
    if (this.#mine.size > 10_000) this.#mine.clear()
    // a rescan reads the whole directory: cheaper than a stat per name only when the batch is a good part of it
    if (files.length > Math.max(BATCH_REFRESH_MAX, this.#entries.size / 4)) {
      this.#requestScan()
      return
    }
    const run = (async () => {
      const touched: Entry[] = []
      for (const file of files) {
        if (file === SUSPEND_FILE) await this.#loadSuspended()
        else {
          const entry = await this.#refreshFile(file)
          if (entry) touched.push(entry)
        }
      }
      // a suspension change concerns every item; otherwise only the refreshed ones changed
      if (files.includes(SUSPEND_FILE)) this.#wake()
      else this.#settle(touched)
    })()
      .catch(this.#failed('queue refresh'))
      .finally(() => this.#refreshing.delete(run))
    this.#refreshing.add(run)
  }

  /** One file another process created or removed; the entry it put. */
  async #refreshFile(file: string): Promise<Entry | undefined> {
    const parsed = parseName(baseOf(file)) as ParsedName
    const id = idOf(parsed)
    const rev = parsed.kind === 'native' ? parsed.name.rev : 0
    const current = this.#entries.get(id)
    const known = current?.file
    const exists = (await this.#statOrNull(file)) !== null
    // Entries change in place, so compare names: a change made meanwhile by this instance is newer.
    if (this.#closed || this.#entries.get(id)?.file !== known) return
    if (!exists) {
      if (known === file) this.#remove(id)
      return
    }
    if (current && (current.rev > rev || known === file)) return
    const entry = await this.#load(file, parsed, current)
    if (!entry || this.#entries.get(id)?.file !== known) return
    this.#put(id, entry)
    return entry
  }

  async #loadSuspended(): Promise<void> {
    const gen = this.#suspendGen
    let raw: Record<string, number | null> = {}
    try {
      raw = JSON.parse(await fsp.readFile(path.join(this.#dir, SUSPEND_FILE), 'utf8'))
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') this.#log.error(`unreadable ${SUSPEND_FILE}: ${(err as Error).message}`)
    }
    // A suspend() in this instance during the read is newer than what was read.
    if (gen !== this.#suspendGen) return
    this.#suspended.clear()
    for (const [k, until] of Object.entries(raw)) {
      this.#suspended.set(k, until)
      if (until !== null) this.#armAt(until)
    }
    this.#unannounceSuspended()
  }

  /** Items of a suspended destination are announced again when it resumes. */
  #unannounceSuspended(): void {
    const now = this.#clock.now()
    for (const e of this.#entries.values()) {
      if (this.#suspendedUntil(e.item.destination, now) !== undefined) e.announced = false
    }
  }

  // -------------------------------------------------------------------------------------------------- helpers

  #stateOf(e: Entry, now: number): 'ready' | 'deferred' | 'leased' | 'quarantined' {
    if (e.state === 'Q') return 'quarantined'
    if (e.state !== 'R') return 'leased'
    return e.next <= now ? 'ready' : 'deferred'
  }

  #itemOf(e: Entry): QueueItem {
    return { ...e.item, nextAttemptAt: e.next, attempts: e.attempts }
  }

  #itemLog(e: Entry | StoredItem): Logger {
    const item = 'item' in e ? e.item : e
    return this.#log.child({ queue_id: item.id, trace_id: item.traceId })
  }

  /** `until` when the destination is suspended now (null: until resumed), undefined when it is not. */
  #suspendedUntil(d: Destination, now: number): number | null | undefined {
    // called per queued item by #wake: skip building the key when nothing is suspended (the usual case)
    if (this.#suspended.size === 0) return undefined
    let latest: number | null | undefined
    for (const key of suspendKeysOf(d)) {
      const until = this.#suspended.get(key)
      if (until === undefined || (until !== null && until <= now)) continue
      if (until === null) return null
      latest = Math.max(latest ?? until, until)
    }
    return latest
  }

  #nameOf(e: Entry, patch: Patch): string {
    return formatNative({
      fmt: e.fmt,
      id: e.item.id,
      rev: e.rev,
      state: e.state,
      nextAttempt: e.next,
      attempts: e.attempts,
      expires: e.expires,
      token: e.token,
      ...patch,
    })
  }

  #apply(e: Entry, file: string, patch: Patch): void {
    e.file = file
    if (patch.fmt !== undefined) e.fmt = patch.fmt
    if (patch.rev !== undefined) e.rev = patch.rev
    if (patch.state !== undefined) e.state = patch.state
    if (patch.nextAttempt !== undefined) e.next = patch.nextAttempt
    if (patch.nextAttempt !== undefined || patch.state !== undefined) e.announced = false
    if (patch.attempts !== undefined) e.attempts = patch.attempts
    if (patch.expires !== undefined) e.expires = patch.expires
    if (patch.token !== undefined) e.token = patch.token
    this.#index(e)
  }

  #put(id: QueueId, entry: Entry): void {
    const old = this.#entries.get(id)
    if (old) this.#byDest.get(destKey(old.item.destination))?.delete(old)
    this.#entries.set(id, entry)
    const k = destKey(entry.item.destination)
    let set = this.#byDest.get(k)
    if (set === undefined) {
      set = new Set()
      this.#byDest.set(k, set)
    }
    set.add(entry)
    if (entry.state === 'L' || entry.state === 'C') this.#expiryAt = Math.min(this.#expiryAt, entry.expires)
    this.#index(entry)
  }

  /** Puts a ready (`R`) entry into its destination's lease index. */
  #index(e: Entry): void {
    if (e.state !== 'R') return
    const k = destKey(e.item.destination)
    let ix = this.#leaseIndex.get(k)
    if (ix === undefined) {
      ix = { ready: new Heap(leaseFirst), later: new Heap(dueFirst) }
      this.#leaseIndex.set(k, ix)
    }
    const slot = { e, seq: ++e.seq, next: e.next }
    ;(e.next <= this.#clock.now() ? ix.ready : ix.later).push(slot)
    // stale slots are dropped as they come out; rebuild when they pile up
    const live = this.#byDest.get(k)?.size ?? 0
    if (ix.ready.size + ix.later.size <= 2 * live + 64) return
    ix.ready.clear()
    ix.later.clear()
    for (const x of this.#byDest.get(k) ?? []) {
      if (x.state === 'R')
        (x.next <= this.#clock.now() ? ix.ready : ix.later).push({ e: x, seq: ++x.seq, next: x.next })
    }
  }

  #live(s: Slot): boolean {
    return s.seq === s.e.seq && s.e.state === 'R' && this.#entries.get(s.e.item.id) === s.e
  }

  /** Moves `e` from the destination set of key `before` to that of its item's destination now. */
  #rekey(e: Entry, before: string): void {
    const old = this.#byDest.get(before)
    old?.delete(e)
    if (old?.size === 0) {
      this.#byDest.delete(before)
      this.#leaseIndex.delete(before)
    }
    const k = destKey(e.item.destination)
    let set = this.#byDest.get(k)
    if (set === undefined) {
      set = new Set()
      this.#byDest.set(k, set)
    }
    set.add(e)
  }

  #remove(id: QueueId): void {
    const old = this.#entries.get(id)
    if (old === undefined) return
    const k = destKey(old.item.destination)
    const set = this.#byDest.get(k)
    set?.delete(old)
    if (set?.size === 0) {
      this.#byDest.delete(k)
      this.#leaseIndex.delete(k)
    }
    this.#entries.delete(id)
  }

  /** The claim: renames the exact name this instance knows. False when another process changed it first. */
  async #rename(e: Entry, patch: Patch): Promise<boolean> {
    // into the item's directory: an item that was elsewhere (a held lease left in place at open) moves home
    const to = this.#homeOf(e.item.id) + this.#nameOf(e, patch)
    // marked before the rename: its watch event can arrive before the rename's own callback
    this.#expect(this.#gone, e.file)
    this.#expect(this.#mine, to)
    try {
      await fsp.rename(path.join(this.#dir, e.file), path.join(this.#dir, to))
    } catch (err) {
      this.#gone.delete(e.file)
      this.#mine.delete(to)
      if (codeOf(err) !== 'ENOENT') throw io(err)
      this.#lostClaim(e.file)
      return false
    }
    this.#apply(e, to, patch)
    if (patch.state === 'L' || patch.state === 'C') this.#expiryAt = Math.min(this.#expiryAt, e.expires)
    return true
  }

  /** Serialises this instance's changes to one item; other processes are excluded by the rename claim. */
  async #withId<T>(id: QueueId, fn: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(id) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.catch(ignore)
    this.#locks.set(id, tail)
    try {
      return await run
    } finally {
      if (this.#locks.get(id) === tail) this.#locks.delete(id)
    }
  }

  #tmpName(): string {
    return formatTmp(process.pid, `${this.#hostTag}_${this.#nonce}`, ++this.#tmpCounter)
  }

  /** Group commit per directory: a caller is covered by a directory fsync that starts after its call. */
  #syncDir(dir: string): Promise<void> {
    if (!this.#fsync) return Promise.resolve()
    const s = this.#dirSync.get(dir) ?? {}
    this.#dirSync.set(dir, s)
    if (s.queued) return s.queued
    const start = (): Promise<void> => {
      const run = (async () => {
        // A handle per sync: one kept open drained 13% slower with fsync on (ext4 on gp3)
        const handle = await fsp.open(path.join(this.#dir, dir), 'r')
        try {
          await handle.sync()
        } finally {
          await handle.close()
        }
      })().finally(() => {
        if (s.running === run) s.running = undefined
      })
      s.running = run
      s.queued = undefined
      return run
    }
    if (!s.running) return start()
    s.queued = s.running.then(start, start)
    return s.queued
  }

  /** Writes `header` + the body of `source` (from `offset`) to a new temp file, fsynced. */
  async #writeCopy(tmp: string, header: Buffer, source: string, offset: number): Promise<void> {
    const out = await fsp.open(path.join(this.#dir, tmp), 'wx')
    try {
      const src = await fsp.open(path.join(this.#dir, source), 'r')
      try {
        await out.write(header)
        const buf = Buffer.alloc(WRITE_CHUNK)
        let pos = offset
        for (;;) {
          const { bytesRead } = await src.read(buf, 0, buf.length, pos)
          if (bytesRead === 0) break
          await out.write(buf.subarray(0, bytesRead))
          pos += bytesRead
        }
      } finally {
        await src.close()
      }
      if (this.#fsync) await out.sync()
    } finally {
      await out.close()
    }
  }

  /**
   * Claims `e` (rename to C), runs `fn`, and on failure renames the claim back so the previous holder or the expiry
   * path can still end the attempt.
   */
  async #claimed(e: Entry, notFound: () => HarakaError<QueueErrorCode>, fn: () => Promise<void>): Promise<void> {
    const prev: Patch = { state: e.state, expires: e.expires, token: e.token }
    const claimed = await this.#rename(e, {
      state: 'C',
      expires: this.#clock.now() + this.#commitMs,
      token: token(),
    })
    if (!claimed) throw notFound()
    try {
      await fn()
    } catch (err) {
      await this.#rename(e, prev).catch(ignore)
      throw err instanceof HarakaError ? err : io(err)
    }
  }

  /** Inside `#claimed`: the item's new content as revision rev+1 in state `patch.state`. */
  async #rewrite(e: Entry, item: StoredItem, patch: Patch): Promise<void> {
    const header = encodeHeader(encodeNative(item))
    const dir = this.#homeOf(item.id)
    const tmp = dir + this.#tmpName()
    try {
      await this.#writeCopy(tmp, header, e.file, e.bodyOffset)
      const final = dir + this.#nameOf(e, { fmt: 4, rev: e.rev + 1, expires: 0, token: '-', ...patch })
      this.#expect(this.#mine, final)
      await fsp.rename(path.join(this.#dir, tmp), path.join(this.#dir, final))
      const claim = e.file
      // the destination is the lease index key: a new one (rebind, bounce) moves the entry before it is indexed again
      const before = destKey(e.item.destination)
      e.item = item
      if (destKey(item.destination) !== before) this.#rekey(e, before)
      this.#apply(e, final, { fmt: 4, rev: e.rev + 1, expires: 0, token: '-', ...patch })
      e.bodyOffset = header.length
      await this.#unlinkQuiet(claim)
      await this.#syncDir(dir)
    } catch (err) {
      await fsp.unlink(path.join(this.#dir, tmp)).catch(ignore)
      throw err
    }
  }

  /** Removes a leased item in one step: unlinking the exact leased name fails if another process changed it. */
  async #dropHeld(e: Entry, lease: Lease): Promise<void> {
    this.#expect(this.#gone, e.file)
    try {
      await fsp.unlink(`${this.#dirPrefix}${e.file}`)
    } catch (err) {
      this.#gone.delete(e.file)
      if (codeOf(err) !== 'ENOENT') throw io(err)
      this.#lostClaim(e.file)
      throw this.#lost(lease)()
    }
    this.#remove(e.item.id)
    await this.#syncDir(dirOf(e.file))
  }

  /** Inside `#claimed`: removes the item. */
  async #drop(e: Entry): Promise<void> {
    await this.#unlinkQuiet(e.file)
    this.#remove(e.item.id)
    await this.#syncDir(dirOf(e.file))
  }

  #emit(item: QueueItem, end: AttemptEnd): void {
    if (!this.#onAttemptEnd) return
    try {
      this.#onAttemptEnd(item, end)
    } catch (err) {
      this.#itemLog(item).error('onAttemptEnd listener failed', err as Error)
    }
  }

  /** The `deferred` event of an attempt that ended without its holder: expiry, crash, removal. */
  #lostAttempt(e: Entry, attempt: number, why: string): void {
    const rcpts = e.item.rcpts.filter(pendingRcpt).map((r) => ({ ...r, status: 'deferred' as const }))
    this.#itemLog(e).warn(`attempt ${attempt} lost: ${why}`)
    this.#emit(this.#itemOf(e), { event: 'deferred', attempt, info: { delayMs: 0, error: why, rcpts } })
  }

  /** onReady for each destination of `entries` that is ready now and not suspended. */
  #announce(entries: Iterable<Entry>): void {
    const now = this.#clock.now()
    const ds = new Map<string, Destination>()
    for (const e of entries) {
      if (e.state !== 'R' || e.next > now || this.#suspendedUntil(e.item.destination, now) !== undefined) continue
      e.announced = true
      ds.set(destKey(e.item.destination), e.item.destination)
    }
    for (const d of ds.values()) {
      for (const listener of this.#listeners) {
        try {
          listener(d)
        } catch (err) {
          this.#log.error('onReady listener failed', err as Error)
        }
      }
    }
  }

  #armAt(at: number): void {
    if (this.#closed || at >= this.#timerAt) return
    clearTimeout(this.#timer)
    this.#timerAt = at
    const delay = Math.min(Math.max(0, at - this.#clock.now()), 2 ** 31 - 1)
    this.#timer = setTimeout(() => this.#wake(), delay)
    this.#timer.unref()
  }

  /** Ends expired leases, announces ready items not yet announced, and arms the timer for the next such moment. */
  #wake(): void {
    if (this.#closed) return
    clearTimeout(this.#timer)
    this.#timerAt = Number.POSITIVE_INFINITY
    this.#settle(this.#entries.values())
  }

  /** `#wake` for some entries: the timer only moves earlier. */
  #settle(entries: Iterable<Entry>): void {
    const now = this.#clock.now()
    let next = Number.POSITIVE_INFINITY
    const due: Entry[] = []
    for (const e of entries) {
      if (e.state === 'L' || e.state === 'C') {
        if (e.expires <= now) void this.#expire(e.item.id)
        else next = Math.min(next, e.expires)
      } else if (e.state === 'R') {
        const until = this.#suspendedUntil(e.item.destination, now)
        if (until === null) continue
        const at = Math.max(e.next, until ?? 0)
        if (at > now) next = Math.min(next, at)
        else if (!e.announced) due.push(e)
      }
    }
    this.#announce(due)
    if (next !== Number.POSITIVE_INFINITY) this.#armAt(next)
  }

  /** Expired lease or abandoned commit: one `deferred` for the lost attempt, then ready again. */
  async #expire(id: QueueId): Promise<void> {
    const busy = this.#locks.get(id)
    if (busy) return void (await busy)
    await this.#withId(id, async () => {
      const e = this.#entries.get(id)
      const now = this.#clock.now()
      if (!e || (e.state !== 'L' && e.state !== 'C') || e.expires > now) return
      const attempt = e.attempts + 1
      const was = e.state === 'L' ? 'lease expired' : 'holder died while recording the outcome'
      if (!(await this.#rename(e, { state: 'R', nextAttempt: now, attempts: attempt, expires: 0, token: '-' }))) return
      this.#lostAttempt(e, attempt, was)
      if (!(await this.#applyAfterAttempt(e))) this.#announce([e])
    }).catch(this.#failed(`expiring ${id}`))
  }

  async #sweep(): Promise<void> {
    const now = this.#clock.now()
    if (now < this.#expiryAt) return
    const expired: Entry[] = []
    let next = Number.POSITIVE_INFINITY
    for (const e of this.#entries.values()) {
      if (e.state !== 'L' && e.state !== 'C') continue
      if (e.expires <= now) expired.push(e)
      else next = Math.min(next, e.expires)
    }
    this.#expiryAt = next
    await Promise.all(expired.map((e) => this.#expire(e.item.id)))
  }

  async #ready(signal: Cancellable): Promise<void> {
    await this.opened
    signal?.throwIfAborted()
    if (this.#closed) throw queueError('QUEUE_IO', 'queue store is closed', undefined, true)
  }

  #newId(req: EnqueueRequest, k: number, batch: string): QueueId {
    const txn = req.origin.txn
    const id = txn && isSafeId(txn) ? `${txn}.${k}` : `${batch}.${k}`
    return (this.#entries.has(id as QueueId) ? `${batch}.${k}` : id) as QueueId
  }

  // ---------------------------------------------------------------------------------------------- QueueStore

  /** One file per item, so each request is an enqueue of its own; a failure removes the requests queued before it. */
  async enqueueMany(reqs: readonly EnqueueRequest[], signal?: Cancellable): Promise<readonly (readonly QueueItem[])[]> {
    const out: (readonly QueueItem[])[] = []
    try {
      for (const req of reqs) out.push(await this.enqueue(req, signal))
    } catch (err) {
      for (const item of out.flat()) await this.remove(item.id).catch(() => {})
      throw err
    }
    return out
  }

  async enqueue(req: EnqueueRequest, signal?: Cancellable): Promise<readonly QueueItem[]> {
    await this.#ready(signal)
    const groups = new Map<string, { destination: Destination; rcpts: QueueRecipient[] }>()
    for (const r of req.rcpts) {
      const destination = queuedDestination({ ...r.destination, domain: r.destination.domain.toLowerCase() }, req)
      const k = destKey(destination)
      const g = groups.get(k) ?? { destination, rcpts: [] }
      groups.set(k, g)
      g.rcpts.push({ address: r.address, params: r.params, status: 'pending', attempts: 0 })
    }
    if (groups.size === 0) {
      await req.body.cancel()
      return []
    }
    const now = this.#clock.now()
    // a held item (JMAP delayed send) is not leased before `holdUntil`; remove() before then cancels it
    const next = Math.max(now, req.holdUntil ?? now)
    const batch = randomUUID().toUpperCase()
    const stored: StoredItem[] = [...groups.values()].map((g, i) => ({
      id: this.#newId(req, i + 1, batch),
      traceId: req.traceId,
      tenant: req.tenant,
      destination: g.destination,
      mailFrom: req.mailFrom,
      mailParams: req.mailParams,
      rcpts: g.rcpts,
      notes: req.notes,
      origin: req.origin,
      size: 0,
      queuedAt: now,
      tlsPolicy: null,
      tlsAttempts: [],
      dsn: req.dsn,
      priority: req.priority ?? 0,
      ...(req.holdUntil === undefined ? {} : { holdUntil: req.holdUntil }),
    }))
    // written in this store's directory, so one directory fsync covers every enqueue of this process
    const files = stored.map((item) => ({
      item,
      tmp: this.#home + this.#tmpName(),
      header: encodeHeader(encodeNative(item)),
    }))
    const queued = queuedEvents(req.body)
    const handles: FileHandle[] = []
    const published: string[] = []
    let size = 0
    try {
      for (const f of files) handles.push(await fsp.open(`${this.#dirPrefix}${f.tmp}`, 'wx'))
      let pending: Uint8Array[] = []
      let pendingBytes = 0
      let first = true
      const flush = async () => {
        const parts = pending
        const bytes = pendingBytes
        pending = []
        pendingBytes = 0
        await Promise.all(
          handles.map((h, i) => {
            if (!first) return h.writev(parts)
            const header = (files[i] as (typeof files)[number]).header
            const combined = Buffer.allocUnsafe(header.length + bytes)
            header.copy(combined, 0)
            let off = header.length
            for (const p of parts) {
              combined.set(p, off)
              off += p.length
            }
            return h.write(combined)
          }),
        )
        first = false
      }
      const reader = queued.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          signal?.throwIfAborted()
          pending.push(value)
          pendingBytes += value.length
          size += value.length
          if (pendingBytes >= WRITE_CHUNK) await flush()
        }
      } finally {
        reader.releaseLock()
      }
      await flush()
      if (this.#fsync) await Promise.all(handles.map((h) => h.sync()))
      await Promise.all(handles.splice(0).map((h) => h.close()))
      signal?.throwIfAborted()
      for (const f of files) {
        const final = `${this.#home}${formatNative({
          fmt: 4,
          id: f.item.id,
          rev: 1,
          state: 'R',
          nextAttempt: next,
          attempts: 0,
          expires: 0,
          token: '-',
        })}`
        this.#expect(this.#mine, final)
        await fsp.rename(`${this.#dirPrefix}${f.tmp}`, `${this.#dirPrefix}${final}`)
        published.push(final)
      }
      await this.#syncDir(this.#home)
    } catch (err) {
      await Promise.all(handles.map((h) => h.close().catch(ignore)))
      for (const f of files) await fsp.unlink(`${this.#dirPrefix}${f.tmp}`).catch(ignore)
      for (const p of published) await this.#unlinkQuiet(p).catch(ignore)
      if (signal?.aborted && err === signal.reason) throw err
      throw err instanceof HarakaError ? err : io(err)
    }
    // Durable now. Another partition's item moves to its owner's directory, whose watch announces it; the rename is
    // not synced: after a crash the item is in one of the two directories, and a scan of either moves it on.
    for (const [i, f] of files.entries()) {
      const home = this.#homeOf(f.item.id)
      if (home === this.#home) continue
      const from = published[i] as string
      const to = home + baseOf(from)
      this.#expect(this.#gone, from)
      try {
        await fsp.rename(`${this.#dirPrefix}${from}`, `${this.#dirPrefix}${to}`)
        published[i] = to
      } catch (err) {
        this.#gone.delete(from)
        this.#itemLog(f.item).warn(`left in ${from} for the next scan: ${(err as Error).message}`)
      }
    }
    const items: QueueItem[] = []
    const owned: Entry[] = []
    for (const [i, f] of files.entries()) {
      const item = { ...f.item, size }
      const entry: Entry = {
        file: published[i] as string,
        fmt: 4,
        rev: 1,
        state: 'R',
        next,
        attempts: 0,
        expires: 0,
        token: '-',
        item,
        bodyOffset: f.header.length,
        announced: false,
        seq: 0,
      }
      // so may this one reach this store through its own watch, during the directory fsync
      if (this.#owns(item.id) && !this.#entries.has(item.id)) {
        this.#put(item.id, entry)
        owned.push(entry)
      }
      items.push(this.#itemOf(entry))
      this.#itemLog(item).info('queued', {
        class: item.destination.class,
        domain: item.destination.domain,
        rcpts: item.rcpts.length,
        size,
      })
    }
    this.#announce(owned)
    if (next > now && owned.length) this.#armAt(next)
    queued.publish(items)
    return items
  }

  async lease(
    destination: Destination,
    limit: number,
    leaseMs: number,
    signal?: Cancellable,
  ): Promise<readonly Lease[]> {
    await this.#ready(signal)
    await this.#sweep()
    const now = this.#clock.now()
    if (this.#suspendedUntil(destination, now) !== undefined) return []
    // the lease index takes the first `limit` in lease order without walking the backlog
    const ix = this.#leaseIndex.get(destKey(destination))
    const picked: Slot[] = []
    const held: Slot[] = []
    if (ix) {
      while ((ix.later.peek()?.next ?? Number.POSITIVE_INFINITY) <= now) ix.ready.push(ix.later.pop() as Slot)
      while (picked.length < limit && ix.ready.size > 0) {
        const slot = ix.ready.pop() as Slot
        if (this.#live(slot)) (this.#locks.has(slot.e.item.id) ? held : picked).push(slot)
      }
    }
    const slots: (Lease | undefined)[] = []
    const claims: Promise<void>[] = []
    for (const { e } of picked) {
      if (signal?.aborted) break
      // the renames of one lease call run in parallel: each is its own claim
      const slot = claims.length
      const claim = this.#withId(e.item.id, async () => {
        if (this.#entries.get(e.item.id) !== e || e.state !== 'R' || e.next > now) return
        const expiresAt = this.#clock.now() + leaseMs
        const t = token()
        const patch: Patch = { state: 'L', expires: expiresAt, token: t }
        if (this.#exclusive || this.#partition) {
          // in memory only: the file keeps its ready name; no other process leases it or changes it (admin requests)
          this.#apply(e, e.file, patch)
          this.#expiryAt = Math.min(this.#expiryAt, expiresAt)
        } else if (!(await this.#rename(e, patch))) return
        slots[slot] = { item: this.#itemOf(e), token: t, expiresAt }
        this.#armAt(expiresAt)
        this.#itemLog(e).debug(`leased for attempt ${e.attempts + 1}`, { expiresAt })
      })
      claims.push(claim)
    }
    const settled = await Promise.allSettled(claims)
    // what was not leased goes back
    for (const slot of [...picked, ...held]) if (this.#live(slot)) ix?.ready.push(slot)
    // in candidate order (priority, then age), whatever order the renames finished in
    const leases = slots.filter((l): l is Lease => l !== undefined)
    await this.#releaseIfAborted(leases, signal)
    const failed = settled.find((s) => s.status === 'rejected')
    // an I/O failure with nothing leased is the caller's; leases that did succeed are handed out (they would expire)
    if (failed && leases.length === 0) throw failed.reason
    return leases
  }

  /** A caller that gave up after the claim never sees its leases: they go back now, not when they expire. */
  async #releaseIfAborted(leases: readonly Lease[], signal: Cancellable): Promise<void> {
    try {
      signal?.throwIfAborted()
    } catch (err) {
      await Promise.all(leases.map((l) => this.release(l).catch(ignore)))
      throw err
    }
  }

  async ready(
    signal?: Cancellable,
  ): Promise<readonly { readonly destination: Destination; readonly count: number; readonly nextAt: number }[]> {
    await this.#ready(signal)
    await this.#sweep()
    const now = this.#clock.now()
    const out: { destination: Destination; count: number; nextAt: number }[] = []
    // per destination, so the suspension and the key are worked out once, not for every queued item
    for (const set of this.#byDest.values()) {
      let destination: Destination | undefined
      let until: number | null | undefined
      let count = 0
      let nextAt = Number.POSITIVE_INFINITY
      for (const e of set) {
        if (e.state !== 'R') continue
        if (destination === undefined) {
          destination = e.item.destination
          until = this.#suspendedUntil(destination, now)
          if (until === null) break
        }
        const at = Math.max(e.next, until ?? 0)
        if (at <= now) count++
        nextAt = Math.min(nextAt, at)
      }
      if (destination !== undefined && until !== null) out.push({ destination, count, nextAt })
    }
    return out.sort((a, b) => a.nextAt - b.nextAt)
  }

  async body(id: QueueId, signal?: Cancellable): Promise<ReadableStream<Uint8Array>> {
    await this.#ready(signal)
    for (let tries = 0; ; tries++) {
      const e = this.#entries.get(id)
      if (!e) {
        if (tries > 0) throw queueError('QUEUE_NOT_FOUND', `queue item ${id} not found`)
        await this.#scan()
        continue
      }
      let handle: FileHandle
      try {
        handle = await fsp.open(`${this.#dirPrefix}${e.file}`, 'r')
      } catch (err) {
        if (codeOf(err) !== 'ENOENT') throw io(err)
        if (tries > 0) throw queueError('QUEUE_NOT_FOUND', `queue item ${id} not found`)
        await this.#scan()
        continue
      }
      // Small bodies fit in one read() and skip the Node Readable -> Web ReadableStream adapter overhead.
      if (e.item.size > 0 && e.item.size <= WRITE_CHUNK) {
        const buf = Buffer.allocUnsafe(e.item.size)
        let off = 0
        try {
          while (off < e.item.size) {
            const { bytesRead } = await handle.read(buf, off, e.item.size - off, e.bodyOffset + off)
            if (bytesRead === 0) break
            off += bytesRead
          }
        } finally {
          await handle.close()
        }
        const out = buf.subarray(0, off)
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(out)
            controller.close()
          },
        })
      }
      // The open handle keeps reading the same bytes across later renames of the file.
      return Readable.toWeb(handle.createReadStream({ start: e.bodyOffset })) as ReadableStream<Uint8Array>
    }
  }

  /** The entry for a lease this instance handed out, or QUEUE_LEASE_LOST. */
  #held(lease: Lease): Entry {
    const e = this.#entries.get(lease.item.id)
    if (e?.state !== 'L' || e.token !== lease.token) {
      throw queueError('QUEUE_LEASE_LOST', `lease on ${lease.item.id} is no longer held`, undefined, true)
    }
    return e
  }

  #lost(lease: Lease) {
    return () => queueError('QUEUE_LEASE_LOST', `lease on ${lease.item.id} was taken over`, undefined, true)
  }

  complete(lease: Lease, rcpts: readonly QueueRecipient[], signal?: Cancellable): Promise<void> {
    return this.#finish(lease, rcpts, null, signal)
  }

  defer(lease: Lease, nextAttemptAt: number, rcpts: readonly QueueRecipient[], signal?: Cancellable): Promise<void> {
    return this.#finish(lease, rcpts, nextAttemptAt, signal)
  }

  /**
   * Records an attempt's outcomes with the item state, then fires its terminal events. Each recipient the attempt
   * covered (pending or deferred when leased) ends exactly once: an outcome the caller omits is `deferred`; when
   * every covered recipient comes back `pending`, nothing was tried and the attempt is `delayed` (v3 DELAY).
   */
  async #finish(
    lease: Lease,
    outcomes: readonly QueueRecipient[],
    nextAttemptAt: number | null,
    signal: Cancellable,
  ): Promise<void> {
    await this.#ready(signal)
    await this.#withId(lease.item.id, async () => {
      const e = this.#held(lease)
      const now = this.#clock.now()
      const attempt = e.attempts + 1
      const given = new Map(outcomes.map((r) => [r.address.address, r]))
      const replyOf = (group: readonly QueueRecipient[]) => given.get(group[0]?.address.address as string)?.lastReply
      const covered = e.item.rcpts.filter(pendingRcpt)
      const delayed = covered.length > 0 && covered.every((r) => given.get(r.address.address)?.status === 'pending')
      const groups = {
        delivered: [] as QueueRecipient[],
        bounced: [] as QueueRecipient[],
        deferred: [] as QueueRecipient[],
      }
      const rcpts = e.item.rcpts.map((r): QueueRecipient => {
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
        const r = e.item.rcpts.find((x) => x.address.address === o.address.address)
        if (!r || !pendingRcpt(r)) {
          this.#itemLog(e).warn(`outcome for ${o.address.address} ignored: not a recipient this attempt covered`)
        }
      }
      const at = nextAttemptAt ?? now
      const remaining = rcpts.some(pendingRcpt)
      const item: StoredItem = { ...e.item, rcpts }
      // Removing the leased name is itself the claim: if another process took the item, the name is gone (ENOENT)
      if (!remaining) await this.#dropHeld(e, lease)
      else {
        await this.#claimed(e, this.#lost(lease), () =>
          this.#rewrite(e, item, { state: 'R', nextAttempt: at, attempts: delayed ? e.attempts : attempt }),
        )
      }
      const final = this.#itemOf(e)
      const log = this.#itemLog(e)
      if (delayed) {
        const info = { retryAfterMs: Math.max(0, at - now), rcpts: covered }
        log.info(`attempt ${attempt} delayed`, { retryAfterMs: info.retryAfterMs })
        this.#emit(final, { event: 'delayed', attempt, info })
      }
      if (groups.delivered.length) {
        log.info(`attempt ${attempt}: delivered`, { rcpts: groups.delivered.length })
        this.#emit(final, {
          event: 'delivered',
          attempt,
          report: {
            host: '',
            ip: '',
            response: replyOf(groups.delivered) ?? { code: 250, lines: [] },
            delayMs: now - e.item.queuedAt,
            port: 0,
            mode: '',
            delivered: groups.delivered,
            secured: false,
            authenticated: false,
            tls: null,
          },
        })
      }
      if (groups.bounced.length) {
        const error = replyOf(groups.bounced) ?? { code: 550, enhanced: '5.0.0', lines: ['bounced'] }
        log.info(`attempt ${attempt}: bounced`, { rcpts: groups.bounced.length, code: error.code })
        this.#emit(final, { event: 'bounce', attempt, error, rcpts: groups.bounced })
      }
      if (groups.deferred.length) {
        const error = replyOf(groups.deferred)?.lines.join(' ') ?? 'deferred'
        const info = { delayMs: Math.max(0, at - now), error, rcpts: groups.deferred }
        log.info(`attempt ${attempt}: deferred`, { rcpts: groups.deferred.length, delayMs: info.delayMs })
        this.#emit(final, { event: 'deferred', attempt, info })
      }
      if (!remaining) {
        await this.#forgetAfterAttempt(e.item.id)
        log.info('removed: no recipient left')
      } else if (await this.#applyAfterAttempt(e)) return
      else if (at <= now) this.#announce([e])
      else this.#armAt(at)
    })
  }

  async release(lease: Lease): Promise<void> {
    await this.#ready(undefined)
    await this.#withId(lease.item.id, async () => {
      const e = this.#held(lease)
      if (!(await this.#rename(e, { state: 'R', expires: 0, token: '-' }))) throw this.#lost(lease)()
      this.#itemLog(e).debug('lease released')
      if (!(await this.#applyAfterAttempt(e))) this.#announce([e])
    })
  }

  /** Waits out another holder's commit (C), which lasts one rewrite unless its process died. */
  async #settled(id: QueueId): Promise<Entry | undefined> {
    for (let i = 0; i < 400; i++) {
      const e = this.#entries.get(id)
      if (e?.state !== 'C' || e.expires <= this.#clock.now()) return e
      await new Promise((r) => setTimeout(r, 5))
      await this.#scan()
    }
    throw queueError('QUEUE_IO', `queue item ${id} is being rewritten`, undefined, true)
  }

  /** For admin changes: `e` claimed from any state; an attempt in flight is ended as lost. */
  async #adminClaim(e: Entry, why: string, fn: () => Promise<void>): Promise<void> {
    const wasLeased = e.state === 'L' || e.state === 'C'
    const attempt = e.attempts + 1
    const before = this.#itemOf(e)
    await this.#claimed(e, () => queueError('QUEUE_NOT_FOUND', `queue item ${e.item.id} changed meanwhile`), fn)
    if (wasLeased) {
      const rcpts = before.rcpts.filter(pendingRcpt).map((r) => ({ ...r, status: 'deferred' as const }))
      this.#itemLog(e).warn(`attempt ${attempt} lost: ${why}`)
      this.#emit(before, { event: 'deferred', attempt, info: { delayMs: 0, error: why, rcpts } })
    }
  }

  async quarantine(id: QueueId, reason: string, signal?: Cancellable): Promise<void> {
    await this.#ready(signal)
    const owner = this.#ownerElsewhere(id)
    if (owner === null) await this.#quarantineHere(id, reason)
    else await this.#ask(owner, 'quarantine', [id, reason])
  }

  async #quarantineHere(id: QueueId, reason: string): Promise<void> {
    if (!this.#entries.has(id)) await this.#scan()
    await this.#withId(id, async () => {
      const e = await this.#settled(id)
      if (!e) throw queueError('QUEUE_NOT_FOUND', `queue item ${id} not found`)
      if (e.state === 'Q') return
      if (this.#inFlight(e)) {
        if (!this.#afterAttempt.has(id)) await this.#deferChange(e, { op: 'quarantine', reason })
        this.#itemLog(e).info('quarantine deferred until the current attempt ends')
        return
      }
      await this.#quarantineEntry(e, reason)
    })
  }

  async #quarantineEntry(e: Entry, reason: string): Promise<void> {
    const item: StoredItem = { ...e.item, quarantined: { reason, at: this.#clock.now() } }
    await this.#adminClaim(e, 'quarantined', () => this.#rewrite(e, item, { state: 'Q' }))
    this.#itemLog(e).warn(`quarantined: ${reason}`)
  }

  /**
   * True when `e` is under delivery by a lease this store holds in memory: its holder still records the attempt's
   * outcome, which a change made now would lose (a delivered recipient sent again after a retry).
   */
  #inFlight(e: Entry): boolean {
    return (this.#exclusive || this.#partition !== undefined) && e.state === 'L' && e.expires > this.#clock.now()
  }

  /**
   * Inside the item's lock, once its attempt has ended and the item is ready: makes the admin change deferred during
   * the attempt. True when there was one. The attempt's outcome is already recorded, so a failure here is logged.
   */
  async #applyAfterAttempt(e: Entry): Promise<boolean> {
    const change = this.#afterAttempt.get(e.item.id)
    if (!change) return false
    let made = true
    try {
      if (change.op === 'remove') await this.#removeEntry(e)
      else await this.#quarantineEntry(e, change.reason)
    } catch (err) {
      this.#itemLog(e).error(`deferred ${change.op} failed`, err as Error)
      made = false
    }
    await this.#forgetAfterAttempt(e.item.id)
    return made
  }

  /** `<home>/<id>.admin`: the deferred change of `id`, kept on disk so a crash during the attempt does not lose it. */
  #markerOf(id: QueueId): string {
    return `${this.#home}${id}${ADMIN_SUFFIX}`
  }

  /** Records `change` for when `e`'s attempt ends; durable before the admin call is answered. */
  async #deferChange(e: Entry, change: AfterAttempt): Promise<void> {
    const tmp = this.#home + this.#tmpName()
    try {
      await fsp.writeFile(path.join(this.#dir, tmp), JSON.stringify({ ...change, at: this.#clock.now() }), {
        flush: this.#fsync,
      })
      await fsp.rename(path.join(this.#dir, tmp), path.join(this.#dir, this.#markerOf(e.item.id)))
      await this.#syncDir(this.#home)
    } catch (err) {
      await fsp.unlink(path.join(this.#dir, tmp)).catch(ignore)
      throw io(err)
    }
    this.#afterAttempt.set(e.item.id, change)
  }

  /** The attempt ended and its deferred change is made, or has nothing left to change. */
  async #forgetAfterAttempt(id: QueueId): Promise<void> {
    if (!this.#afterAttempt.delete(id)) return
    // a marker left by a crash here is made again at the next open, and finds it done
    await this.#unlinkQuiet(this.#markerOf(id)).catch(this.#failed(`removing ${this.#markerOf(id)}`))
  }

  /**
   * At open, before anything is leased: the changes a previous run deferred and did not live to make. Its leases died
   * with it, so each attempt has ended; a marker whose item is gone, or already quarantined, is done.
   */
  async #recoverAfterAttempt(): Promise<void> {
    for (const name of await fsp.readdir(path.join(this.#dir, this.#home))) {
      if (!name.endsWith(ADMIN_SUFFIX)) continue
      const id = name.slice(0, -ADMIN_SUFFIX.length) as QueueId
      const change = markerChange(await fsp.readFile(path.join(this.#dir, this.#home, name), 'utf8'))
      const e = this.#entries.get(id)
      if (change && e && !(change.op === 'quarantine' && e.state === 'Q')) {
        this.#afterAttempt.set(id, change)
        await this.#withId(id, () => this.#applyAfterAttempt(e))
        continue
      }
      if (!change) this.#log.error(`unreadable ${this.#home}${name}, removed`)
      await this.#unlinkQuiet(this.#home + name)
    }
  }

  async get(id: QueueId, signal?: Cancellable): Promise<QueueItem | null> {
    await this.#ready(signal)
    let e: Entry | undefined
    if (this.#owns(id)) {
      if (!this.#entries.has(id)) await this.#scan()
      e = this.#entries.get(id)
    } else e = (await this.#readOthers([this.#homeOf(id)], id))[0]
    // a move under way, or one cut short
    e ??= (await this.#readOthers(await this.#otherDirs(), id))[0]
    return e ? this.#itemOf(e) : null
  }

  /** Every item: this store's, and the other partitions' read for this call only. */
  async #everything(): Promise<Entry[]> {
    await this.#scan()
    return [...this.#entries.values(), ...(await this.#readOthers(await this.#otherDirs(), null))]
  }

  /** The items in `dirs` (only `id`'s when given) that this store does not index, read and not kept. */
  async #readOthers(dirs: readonly string[], id: QueueId | null): Promise<Entry[]> {
    const best = new Map<QueueId, { file: string; parsed: ParsedName; rev: number }>()
    for (const dir of dirs) {
      for (const name of await fsp.readdir(path.join(this.#dir, dir))) {
        const parsed = parseName(name)
        if (!parsed) continue
        const found = idOf(parsed)
        if ((id !== null && found !== id) || this.#entries.has(found)) continue
        const rev = parsed.kind === 'native' ? parsed.name.rev : 0
        const prev = best.get(found)
        if (!prev || prev.rev < rev) best.set(found, { file: dir + name, parsed, rev })
      }
    }
    const out: Entry[] = []
    for (const { file, parsed } of best.values()) {
      const e = await this.#load(file, parsed, undefined, true)
      if (e) out.push(e)
    }
    return out
  }

  #matches(e: Entry, f: QueueFilter, now: number): boolean {
    const i = e.item
    if (f.id !== undefined && i.id !== f.id) return false
    if (f.class !== undefined && i.destination.class !== f.class) return false
    if (f.domain !== undefined && i.destination.domain !== f.domain.toLowerCase()) return false
    if (f.tenant !== undefined && i.tenant !== f.tenant) return false
    if (f.from !== undefined && !i.mailFrom.address.toLowerCase().includes(f.from.toLowerCase())) return false
    if (f.rcpt !== undefined) {
      const needle = f.rcpt.toLowerCase()
      if (!i.rcpts.some((r) => r.address.address.toLowerCase().includes(needle))) return false
    }
    if (f.state !== undefined && this.#stateOf(e, now) !== f.state) return false
    if (f.olderThan !== undefined && i.queuedAt >= f.olderThan) return false
    if (f.campaign !== undefined && i.destination.campaign !== f.campaign) return false
    if (f.pool !== undefined && i.destination.pool !== f.pool) return false
    if (f.category !== undefined && !deferredCategories(i.rcpts).includes(f.category)) return false
    return true
  }

  async list(
    filter: QueueFilter,
    page: { readonly cursor?: string; readonly limit: number },
    signal?: Cancellable,
  ): Promise<{ readonly items: readonly QueueItem[]; readonly cursor: string | null }> {
    const after = afterItem(page.cursor || undefined)
    await this.#ready(signal)
    const now = this.#clock.now()
    const rows = (await this.#everything())
      .filter((e) => this.#matches(e, filter, now))
      .sort((a, b) => a.item.queuedAt - b.item.queuedAt || cmp(a.item.id, b.item.id))
      .filter(
        (e) =>
          !after || e.item.queuedAt > after.queuedAt || (e.item.queuedAt === after.queuedAt && e.item.id > after.id),
      )
    const items = rows.slice(0, page.limit).map((e) => this.#itemOf(e))
    const last = items.at(-1)
    return { items, cursor: rows.length > page.limit && last ? itemCursor(last) : null }
  }

  retryNow(filter: QueueFilter, signal?: Cancellable): Promise<number> {
    return this.#everywhere('retryNow', [filter], () => this.#retryNowHere(filter, signal), signal)
  }

  async #retryNowHere(filter: QueueFilter, signal?: Cancellable): Promise<number> {
    await this.#scan()
    const now = this.#clock.now()
    let count = 0
    const targets = [...this.#entries.values()].filter(
      (e) =>
        this.#matches(e, filter, now) &&
        ((e.state === 'R' && e.next > now) || (e.state === 'Q' && filter.state === 'quarantined')),
    )
    for (const t of targets) {
      signal?.throwIfAborted()
      await this.#withId(t.item.id, async () => {
        const e = this.#entries.get(t.item.id)
        if (e !== t) return
        if (e.state === 'R') {
          if (!(await this.#rename(e, { nextAttempt: now }))) return
        } else {
          const { quarantined: _q, ...item } = e.item
          await this.#adminClaim(e, 'retry', () => this.#rewrite(e, item, { state: 'R', nextAttempt: now }))
        }
        count++
        this.#itemLog(e).info('retry now')
      })
    }
    this.#announce(targets)
    return count
  }

  async suspension(target: SuspendTarget, signal?: Cancellable): Promise<{ readonly until: number | null } | null> {
    await this.#ready(signal)
    const until = this.#suspended.get(suspendKey(target))
    return until === undefined || (until !== null && until <= this.#clock.now()) ? null : { until }
  }

  rebind(filter: QueueFilter, pool: string | null, signal?: Cancellable): Promise<number> {
    return this.#everywhere('rebind', [filter, pool], () => this.#rebindHere(filter, pool, signal), signal)
  }

  #rebindHere(filter: QueueFilter, pool: string | null, signal?: Cancellable): Promise<number> {
    return this.#move(filter, (d) => withPool(d, pool), false, 'rebound', signal)
  }

  async bounceMatching(filter: QueueFilter, reason: string, signal?: Cancellable): Promise<number> {
    checkBounceReason(reason)
    return this.#everywhere('bounceMatching', [filter, reason], () => this.#bounceHere(filter, reason, signal), signal)
  }

  #bounceHere(filter: QueueFilter, reason: string, signal?: Cancellable): Promise<number> {
    return this.#move(filter, (d) => bounceDestination(d, reason), true, 'bounced by an operator', signal)
  }

  /** Rewrites the matching queued items, neither leased nor quarantined, with destination `to(old)`; `due`: ready now. */
  async #move(
    filter: QueueFilter,
    to: (d: Destination) => Destination,
    due: boolean,
    what: string,
    signal?: Cancellable,
  ): Promise<number> {
    await this.#scan()
    const now = this.#clock.now()
    const targets = [...this.#entries.values()].filter((e) => e.state === 'R' && this.#matches(e, filter, now))
    let count = 0
    for (const t of targets) {
      signal?.throwIfAborted()
      await this.#withId(t.item.id, async () => {
        const e = this.#entries.get(t.item.id)
        if (e !== t || e.state !== 'R') return
        const destination = to(e.item.destination)
        if (!due && destKey(destination) === destKey(e.item.destination)) return
        const patch: Patch = due ? { state: 'R', nextAttempt: Math.min(e.next, now) } : { state: 'R' }
        try {
          await this.#claimed(
            e,
            () => queueError('QUEUE_NOT_FOUND', 'claimed elsewhere'),
            () => this.#rewrite(e, { ...e.item, destination }, patch),
          )
        } catch (err) {
          // another process leased the item between the scan and the claim: it is no longer a queued match
          /* node:coverage ignore next 2 */
          if ((err as HarakaError).code === 'QUEUE_NOT_FOUND') return
          throw err
        }
        count++
        this.#itemLog(e).info(what, { pool: destination.pool ?? null })
      })
    }
    this.#announce(targets)
    return count
  }

  async remove(id: QueueId, signal?: Cancellable): Promise<boolean | 'pending'> {
    await this.#ready(signal)
    const owner = this.#ownerElsewhere(id)
    return owner === null ? this.#removeHere(id) : ((await this.#ask(owner, 'remove', [id])) as boolean | 'pending')
  }

  async #removeHere(id: QueueId): Promise<boolean | 'pending'> {
    if (!this.#entries.has(id)) await this.#scan()
    return this.#withId(id, async () => {
      const e = await this.#settled(id)
      if (!e) return false
      if (this.#inFlight(e)) {
        if (this.#afterAttempt.get(id)?.op === 'remove') return false
        await this.#deferChange(e, { op: 'remove' })
        this.#itemLog(e).info('removal deferred until the current attempt ends')
        return 'pending'
      }
      try {
        await this.#removeEntry(e)
      } catch (err) {
        if ((err as HarakaError).code === 'QUEUE_NOT_FOUND') return false
        throw err
      }
      return true
    })
  }

  async #removeEntry(e: Entry): Promise<void> {
    await this.#adminClaim(e, 'removed by admin', () => this.#drop(e))
    this.#itemLog(e).info('removed by admin')
  }

  /** `until` null suspends until resumed; a time not in the future resumes. Shared with other processes by a file. */
  async suspend(target: SuspendTarget, until: number | null): Promise<void> {
    await this.#ready(undefined)
    await this.#loadSuspended()
    const k = suspendKey(target)
    const resume = until !== null && until <= this.#clock.now()
    const written = new Map(this.#suspended)
    if (resume) written.delete(k)
    else written.set(k, until)
    const tmp = this.#tmpName()
    try {
      await fsp.writeFile(path.join(this.#dir, tmp), JSON.stringify(Object.fromEntries(written)))
      await fsp.rename(path.join(this.#dir, tmp), path.join(this.#dir, SUSPEND_FILE))
    } catch (err) {
      await fsp.unlink(path.join(this.#dir, tmp)).catch(ignore)
      throw io(err)
    }
    this.#gone.add(SUSPEND_FILE)
    await this.#syncDir('')
    // A watch-triggered reload that read the file before the rename must not undo this change.
    this.#suspendGen++
    this.#suspended.clear()
    for (const [key, u] of written) this.#suspended.set(key, u)
    this.#unannounceSuspended()
    this.#log.info(resume ? `resumed ${k}` : `suspended ${k} until ${until ?? 'resumed'}`)
    if (resume) this.#wake()
    else if (until !== null) this.#armAt(until)
  }

  async stats(signal?: Cancellable): Promise<QueueStats> {
    await this.#ready(signal)
    const entries = await this.#everything()
    const byClass = new Map<string, number>()
    const byClassState = new Map<string, { class: TrafficClass; state: QueueState; count: number }>()
    let bytes = 0
    let oldest: number | null = null
    for (const e of entries) {
      const cls = e.item.destination.class
      byClass.set(cls, (byClass.get(cls) ?? 0) + 1)
      const state = this.#stateOf(e, this.#clock.now())
      const k = `${cls}\0${state}`
      const row = byClassState.get(k) ?? { class: cls, state, count: 0 }
      row.count++
      byClassState.set(k, row)
      bytes += e.item.size
      oldest = oldest === null ? e.item.queuedAt : Math.min(oldest, e.item.queuedAt)
    }
    return { items: entries.length, bytes, byClass, oldest, byClassState: [...byClassState.values()] }
  }

  async summary(
    by: QueueGroupBy,
    filter: QueueGroupFilter,
    page: { readonly cursor?: string; readonly limit: number; readonly categories?: boolean },
    signal?: Cancellable,
  ): Promise<{ readonly groups: readonly QueueGroup[]; readonly cursor: string | null }> {
    await this.#ready(signal)
    const entries = await this.#everything()
    const now = this.#clock.now()
    const stateOf = (e: Entry) => this.#stateOf(e, now)
    function* rows() {
      for (const e of entries) {
        const { destination: d, tenant } = e.item
        if (groupMatches(d, tenant, filter))
          yield {
            key: groupKey(d, tenant, by),
            state: stateOf(e),
            queuedAt: e.item.queuedAt,
            next: e.next,
            rcpts: e.item.rcpts,
          }
      }
    }
    return summarize(rows(), page)
  }

  // ------------------------------------------------------------------------------- admin changes, partitioned

  /** The partition owning `id` when another worker does; null when this store changes it. */
  #ownerElsewhere(id: QueueId): number | null {
    if (!this.#partition) return null
    const n = partitionOf(id, this.#partition.count)
    return n === this.#partition.index ? null : n
  }

  /** The owner of partition `n`, which alone knows its leases, applies `op`. */
  async #ask(n: number, op: QueueAdminOp, args: readonly unknown[]): Promise<unknown> {
    if (!this.#admin) throw queueError('QUEUE_IO', `queue partition ${n}: no route to its owner`)
    return this.#admin(n, op, args)
  }

  /**
   * `here` for this store's items plus `op` in every other partition's worker: the total count. Every partition runs to
   * its end; when one fails, a QueuePartitionsError says what each did.
   */
  async #everywhere(
    op: QueueAdminOp,
    args: readonly unknown[],
    here: () => Promise<number>,
    signal: Cancellable,
  ): Promise<number> {
    await this.#ready(signal)
    const others: number[] = []
    for (let n = 0; n < (this.#partition?.count ?? 0); n++) if (n !== this.#partition?.index) others.push(n)
    if (others.length === 0) return here()
    const settled = await Promise.allSettled([here(), ...others.map((n) => this.#ask(n, op, args) as Promise<number>)])
    const partitions = [(this.#partition as { readonly index: number }).index, ...others]
    const results = settled.map(
      (r, i): PartitionResult =>
        r.status === 'fulfilled'
          ? { partition: partitions[i] as number, count: r.value }
          : { partition: partitions[i] as number, error: (r.reason as Error).message },
    )
    const failed = settled.filter((r) => r.status === 'rejected')
    if (failed.length === 0) return settled.reduce((sum, r) => sum + (r as PromiseFulfilledResult<number>).value, 0)
    const temporary = failed.every((r) => (r.reason as Partial<HarakaError>).temporary === true)
    throw new QueuePartitionsError(op, results, temporary)
  }

  /** In the worker owning this partition: an admin change another worker asked for (`admin`). */
  async applyAdmin(op: QueueAdminOp, args: readonly unknown[]): Promise<unknown> {
    await this.#ready(undefined)
    const [a, b] = args as [never, never]
    switch (op) {
      case 'remove':
        return this.#removeHere(a)
      case 'quarantine':
        return this.#quarantineHere(a, b)
      case 'retryNow':
        return this.#retryNowHere(a)
      case 'rebind':
        return this.#rebindHere(a, b)
      case 'bounceMatching':
        return this.#bounceHere(a, b)
    }
  }

  onReady(listener: (destination: Destination) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#timer)
    clearInterval(this.#rescan)
    clearTimeout(this.#changedTimer)
    for (const w of this.#watchers) w.close()
    await this.opened.catch(ignore)
    // before the locks: a refresh can start an expiry
    await Promise.all(this.#refreshing)
    await Promise.all([...this.#locks.values()])
    await this.#scanning?.catch(ignore)
    this.#listeners.clear()
  }
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export function createFsQueueStore(options: FsQueueStoreOptions): FsQueueStore {
  return new FsQueueStore(options)
}
