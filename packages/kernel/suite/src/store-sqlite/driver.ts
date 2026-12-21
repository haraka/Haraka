import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type AccountId, retryBusy } from 'haraka/core'
import { FilesError } from '#files'
import { GroupwareError } from '#groupware'
import {
  type AccountDriver,
  type AccountOpenOptions,
  type DriverCapabilities,
  type EngineOptions,
  engineDriver,
  engineFilesDriver,
  engineGroupwareDriver,
  FilesEngine,
  type FilesDriver,
  type FilesRunner,
  filesError,
  runFilesSync,
  GroupwareEngine,
  type GroupwareDriver,
  type GroupwareRunner,
  groupwareError,
  type MailStoreDriver,
  normalizeMailboxName,
  runSync,
  StoreEngine,
  StoreError,
  userScope,
  type VerifyReport,
} from '#store'
import { CommitRounds, GroupCommit, type GroupCommitStats } from './group-commit.ts'
import { SqliteFilesTables } from './files-tables.ts'
import { SqliteGroupwareTables } from './groupware-tables.ts'
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts'
import { SqliteTables } from './tables.ts'

export interface SqliteDriverOptions extends EngineOptions {
  /** One file per account under here (08 §11.2). */
  readonly dir: string
  readonly pageSize?: number
  /** Longest a group waits for more calls (store.ini `limits.group_commit_window`). */
  readonly groupCommitMs?: number
  /**
   * Durable past the drive cache: on macOS fsync stops at the drive cache (trial build §4.3) and F_FULLFSYNC costs
   * ~5 ms. Commits run synchronous=NORMAL and each WAL is fsynced by libuv (F_FULLFSYNC on macOS) off the loop, in
   * rounds shared by every account file (`CommitRounds`). Off: synchronous=FULL with SQLite's plain fsync, which
   * blocks the loop and on macOS stops at the drive cache.
   */
  readonly fullfsync?: boolean
  /**
   * False (store.ini `[main] fsync = false`): account files run `synchronous = OFF` (no fsync of the WAL, also not
   * at checkpoints), `fullfsync` is ignored, `syncFile` returns at once, and a new account's directory is not
   * fsynced. A process crash loses nothing (the WAL is in the OS cache); a power loss or kernel crash can lose recent
   * commits. Default true.
   */
  readonly fsync?: boolean
  /** A store process serves only the accounts it owns (sharding by account hash). */
  readonly owns?: (account: AccountId) => boolean
  /**
   * Account files with an open connection (each holds four descriptors and its page cache); past it the least recently
   * used idle one closes, and its next call opens it again. Default 256.
   */
  readonly maxOpenAccounts?: number
  /** One line for the operator: `migrate` reports its progress and a summary here. */
  readonly log?: (line: string) => void
  /** `migrate` logs a progress line after this many stores (default 1000). */
  readonly progressEvery?: number
}

export interface SqliteDriver extends MailStoreDriver {
  /** Group-commit counters per open account, for measurements. */
  stats(): GroupCommitStats
  /**
   * fsyncs another file (a blob segment) in this driver's next commit round, so every fsync of a store process
   * runs together and none overlaps a COMMIT. Resolves once the file is durable.
   */
  syncFile(file: string): Promise<void>
  /**
   * A PASSIVE WAL checkpoint of another SQLite file (the blob-pack catalog), here, so its page copies and fsyncs block
   * this process's loop instead of a protocol process's.
   */
  checkpointFile(file: string): Promise<void>
  /** Calendars and contacts in the same account files, committed in the same groups as mail. */
  readonly groupware: GroupwareDriver
  /** The file tree in the same account files, committed in the same groups as mail. */
  readonly files: FilesDriver
}

export const SQLITE_CAPABILITIES: DriverCapabilities = {
  acl: true,
  metadata: true,
  queryKeys: ['all', 'uid', 'flag', 'size', 'date', 'age', 'text', 'header', 'modseq', 'emailId', 'threadId'],
  sortInDriver: true,
  saveDate: true,
}

export function accountHash(account: AccountId): string {
  return createHash('sha256').update(account).digest('hex')
}

/** Longest name whose hex, with `.sqlite.tmp`, still fits NAME_MAX (255 bytes). */
const HEX_NAME_BYTES = 120
const LONG = '.long.sqlite'

/**
 * `<dir>/<2 hex of sha256>/<hex of the name>.sqlite`: reversible and safe on case-insensitive file systems. A longer
 * name (an address may run to 254 octets) is `<sha256>.long.sqlite`, and `accounts` reads it back from the file.
 */
export function accountFile(dir: string, account: AccountId): string {
  const hash = accountHash(account)
  const name = Buffer.from(account)
  const base = name.length <= HEX_NAME_BYTES ? `${name.toString('hex')}.sqlite` : `${hash}${LONG}`
  return path.join(dir, hash.slice(0, 2), base)
}

function storedName(file: string): AccountId {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return (db.prepare('SELECT name FROM account WHERE id = 1').get() as { name: AccountId }).name
  } finally {
    db.close()
  }
}

/** An account's engine and tables live as long as the driver; only the connection closes and opens again. */
interface Open {
  readonly gc: GroupCommit
  readonly engine: StoreEngine
  readonly gw: SqliteGroupwareTables
  readonly ft: SqliteFilesTables
  connected: boolean
  disconnect(): void
  reconnect(): void
  close(): Promise<void>
}

/** Opens an account file with the driver's pragmas (WAL, `synchronous` by `fsync`, foreign keys). */
export function openAccountDb(file: string, opts: Pick<SqliteDriverOptions, 'fsync' | 'fullfsync'>): DatabaseSync {
  const db = new DatabaseSync(file)
  // busy_timeout first: a second process opening a new account file races for the WAL switch
  db.exec('PRAGMA busy_timeout = 5000')
  const synchronous = opts.fsync === false ? 'OFF' : 'FULL'
  retryBusy(() => db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = ${synchronous}; PRAGMA foreign_keys = ON`))
  if (opts.fullfsync && opts.fsync !== false) db.exec('PRAGMA fullfsync = ON; PRAGMA checkpoint_fullfsync = ON')
  return db
}

const versionOf = (db: DatabaseSync) =>
  Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)

/** Brings one file to SCHEMA_VERSION in one transaction; refuses a newer file. Returns the version found. */
export function migrateDb(db: DatabaseSync): number {
  const found = versionOf(db)
  if (found > SCHEMA_VERSION)
    throw new StoreError('STORE_SCHEMA', `store schema ${found} is newer than this server (${SCHEMA_VERSION})`)
  if (found === SCHEMA_VERSION) return found
  db.exec('BEGIN IMMEDIATE')
  try {
    for (let v = found; v < SCHEMA_VERSION; v++) db.exec(MIGRATIONS[v] as string)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw new StoreError('STORE_SCHEMA', `migration from ${found} failed`, { cause: err })
  }
  return found
}

const SQLITE_MAGIC = 'SQLite format 3\0'

/**
 * The schema version in the file header (`user_version`, 4 bytes at offset 60) without opening the file; null when it
 * has no SQLite header. A WAL not yet checkpointed can only hold a newer version than this, never an older one.
 */
function peekVersion(file: string): number | null {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(64)
    if (fs.readSync(fd, head, 0, 64, 0) < 64 || head.toString('latin1', 0, 16) !== SQLITE_MAGIC) return null
    return head.readUInt32BE(60)
  } finally {
    fs.closeSync(fd)
  }
}

/** A failed migration as one StoreError that names the file. */
function migrationError(file: string, err: unknown): StoreError {
  const code = err instanceof StoreError ? err.code : 'STORE_CORRUPT'
  const reason = (err as Error).message.replaceAll('\n', ' ')
  return new StoreError(code, `account store ${file}: ${reason}`, { cause: err })
}

function fsyncDir(dir: string): void {
  const fd = fs.openSync(dir, 'r')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/** The in-process store-sqlite driver: what a store process runs, and what nodes=0 and tests run directly. */
export function createSqliteDriver(opts: SqliteDriverOptions): SqliteDriver {
  const pageSize = opts.pageSize ?? 500
  const open = new Map<AccountId, Open>()
  const fsync = opts.fsync ?? true
  const rounds = opts.fullfsync && fsync ? new CommitRounds() : null
  const owns = opts.owns ?? (() => true)
  // one open per blob batch or WAL sync: microseconds next to the F_FULLFSYNC, and no handle outlives its file
  const fsyncFile = async (file: string) => {
    if (!fsync) return
    const handle = await fs.promises.open(file, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  const check = (account: AccountId) => {
    if (!owns(account)) throw new StoreError('STORE_UNAVAILABLE', `account ${account} belongs to another store process`)
  }

  const maxOpen = opts.maxOpenAccounts ?? 256
  /** Connected accounts, least recently used first. */
  const connected = new Map<AccountId, Open>()

  const use = (account: AccountId, o: Open): Open => {
    // a failed sync may have lost a commit: a new connection reads what the file holds
    if (o.gc.failed && o.gc.idle) o.disconnect()
    if (!o.connected) o.reconnect()
    connected.delete(account)
    for (const [a, c] of connected) {
      if (connected.size < maxOpen) break
      if (!c.gc.idle) continue
      c.disconnect()
      connected.delete(a)
    }
    connected.set(account, o)
    return o
  }

  const get = (account: AccountId): Open => {
    const cached = open.get(account)
    if (cached) return use(account, cached)
    const file = accountFile(opts.dir, account)
    if (!fs.existsSync(file)) throw new StoreError('STORE_NO_MAILBOX', `account ${account} does not exist`)
    // the WAL is there to open: a sync follows its COMMIT, and a connection with a sync in flight is not idle
    const syncWal = rounds ? () => fsyncFile(`${file}-wal`) : null
    const connect = () => {
      const db = openAccountDb(file, opts)
      migrateDb(db)
      // checkpoint_fullfsync stays on: a checkpoint must reach the platter before the WAL it copied is reused.
      // NORMAL: COMMIT only writes the WAL; GroupCommit fsyncs it before any call of the group resolves.
      if (syncWal) db.exec('PRAGMA synchronous = NORMAL')
      return db
    }
    const db = connect()
    const gc = new GroupCommit(
      db,
      opts.groupCommitMs ?? 2,
      syncWal ? { rounds: rounds as CommitRounds, sync: syncWal } : undefined,
    )
    const tables = new SqliteTables(db)
    const gw = new SqliteGroupwareTables(db)
    const ft = new SqliteFilesTables(db)
    const entry: Open = {
      gc,
      engine: new StoreEngine(account, tables, opts),
      gw,
      ft,
      connected: true,
      disconnect() {
        entry.connected = false
        tables.clearCache()
        gc.db.close()
      },
      reconnect() {
        const next = connect()
        gc.reconnect(next)
        tables.reconnect(next)
        gw.reconnect(next)
        ft.reconnect(next)
        entry.connected = true
      },
      async close() {
        await gc.drain()
        if (!entry.connected) return
        tables.clearCache()
        gc.db.close()
      },
    }
    open.set(account, entry)
    return use(account, entry)
  }

  const accountDriver = (account: AccountId, o: Open, scope?: AccountOpenOptions): AccountDriver => {
    const base = engineDriver(o.engine, {
      run: (fn, signal) => use(account, o).gc.run(fn, signal),
      runRead: (fn, signal) => use(account, o).gc.read(fn, signal),
      pageSize,
      ...userScope(scope),
    })
    return {
      ...base,
      async verify(signal) {
        const report = await base.verify(signal)
        const problems: VerifyReport['problems'][number][] = [...report.problems]
        const integrity = await use(account, o).gc.read(
          () => o.gc.db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[],
          signal,
        )
        for (const r of integrity)
          if (r.integrity_check !== 'ok')
            problems.push({ code: 'sqlite-integrity', detail: `${account}: ${r.integrity_check}` })
        const fk = await use(account, o).gc.read(() => o.gc.db.prepare('PRAGMA foreign_key_check').all(), signal)
        if (fk.length) problems.push({ code: 'sqlite-foreign-key', detail: `${account}: ${JSON.stringify(fk)}` })
        return { ok: problems.length === 0, problems }
      },
    }
  }

  const close = async (account: AccountId) => {
    const o = open.get(account)
    if (!o) return
    open.delete(account)
    connected.delete(account)
    await o.close()
  }

  async function* files(): AsyncGenerator<{ account: AccountId; file: string }> {
    if (!fs.existsSync(opts.dir)) return
    for (const shard of (await fs.promises.readdir(opts.dir)).sort()) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue
      for (const name of (await fs.promises.readdir(path.join(opts.dir, shard))).sort()) {
        const file = path.join(opts.dir, shard, name)
        const m = /^([0-9a-f]*)\.sqlite$/.exec(name)
        let account: AccountId
        if (m) account = Buffer.from(m[1] as string, 'hex').toString() as AccountId
        else if (name.endsWith(LONG)) account = storedName(file)
        else continue
        if (owns(account)) yield { account, file }
      }
    }
  }

  const gwEngine = new GroupwareEngine()
  const gwOpen = (account: AccountId): Open => {
    try {
      check(account)
      return get(account)
    } catch (err) {
      if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX')
        throw new GroupwareError('GW_NO_COLLECTION', `account ${account} does not exist`)
      throw groupwareError(err)
    }
  }
  const gwRunner =
    (account: AccountId, o: Open): GroupwareRunner =>
    (step, mode, signal) =>
      (mode === 'read'
        ? use(account, o).gc.read(() => runSync(step(), o.gw), signal)
        : use(account, o).gc.run(() => o.gw.atomic(() => runSync(step(), o.gw)), signal)
      ).catch((err: unknown) => {
        throw groupwareError(err)
      })
  const groupware: GroupwareDriver = {
    name: 'sqlite',
    async open(account, defaults, signal) {
      signal?.throwIfAborted()
      const run = gwRunner(account, gwOpen(account))
      if (defaults) await run(() => gwEngine.seed(defaults), 'write')
      return engineGroupwareDriver(account, gwEngine, run, pageSize)
    },
    async deleteAccount(account, signal) {
      signal?.throwIfAborted()
      if (!fs.existsSync(accountFile(opts.dir, account))) return
      const o = gwOpen(account)
      await o.gc.run(() => o.gw.reset())
    },
    accounts: (signal) => mailDriver.accounts(signal),
  }

  const filesEngine = new FilesEngine(opts.now ? { now: opts.now } : {})
  const filesOpen = (account: AccountId): Open => {
    try {
      check(account)
      return get(account)
    } catch (err) {
      if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX')
        throw new FilesError('FILES_NO_NODE', `account ${account} does not exist`)
      throw filesError(err)
    }
  }
  const filesRunner =
    (account: AccountId, o: Open): FilesRunner =>
    (step, mode, signal) =>
      (mode === 'read'
        ? use(account, o).gc.read(() => runFilesSync(step(), o.ft), signal)
        : use(account, o).gc.run(() => o.ft.atomic(() => runFilesSync(step(), o.ft)), signal)
      ).catch((err: unknown) => {
        throw filesError(err)
      })
  const filesDriver: FilesDriver = {
    name: 'sqlite',
    async open(account, seed, signal) {
      signal?.throwIfAborted()
      const run = filesRunner(account, filesOpen(account))
      if (seed) await run(() => filesEngine.seed(), 'write')
      return engineFilesDriver(account, filesEngine, run, pageSize)
    },
    async deleteAccount(account, signal) {
      signal?.throwIfAborted()
      if (!fs.existsSync(accountFile(opts.dir, account))) return
      const o = filesOpen(account)
      await o.gc.run(() => o.ft.reset())
    },
    accounts: (signal) => mailDriver.accounts(signal),
  }

  const checkpointed = new Map<string, DatabaseSync>()
  const checkpointFile = async (file: string) => {
    let db = checkpointed.get(file)
    if (!db) {
      db = new DatabaseSync(file)
      db.exec('PRAGMA busy_timeout = 5000')
      checkpointed.set(file, db)
    }
    db.exec('PRAGMA wal_checkpoint(PASSIVE)')
  }

  const mailDriver: SqliteDriver = {
    name: 'sqlite',
    capabilities: SQLITE_CAPABILITIES,
    async open(account, signal, scope) {
      signal?.throwIfAborted()
      check(account)
      return accountDriver(account, get(account), scope)
    },
    async createAccount(account, init, signal) {
      signal?.throwIfAborted()
      check(account)
      for (const mb of init.mailboxes) normalizeMailboxName(mb.name)
      const file = accountFile(opts.dir, account)
      if (fs.existsSync(file)) throw new StoreError('STORE_EXISTS', `account ${account} exists`)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      // built under a temporary name and renamed: an account file exists only complete
      const tmp = `${file}.tmp`
      fs.rmSync(tmp, { force: true })
      const db = openAccountDb(tmp, opts)
      try {
        migrateDb(db)
        const tables = new SqliteTables(db)
        db.prepare(
          'INSERT INTO account (id, name, modseq, uidvalidity, trimmed_below, next_mailbox, storage, messages) VALUES (1, ?, 0, 0, 1, 1, 0, 0)',
        ).run(account)
        new StoreEngine(account, tables, opts).init(init.mailboxes)
        db.exec('PRAGMA journal_mode = DELETE')
      } finally {
        db.close()
      }
      fs.renameSync(tmp, file)
      if (fsync) fsyncDir(path.dirname(file))
    },
    async deleteAccount(account, signal) {
      signal?.throwIfAborted()
      check(account)
      await close(account)
      const file = accountFile(opts.dir, account)
      for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true })
    },
    async *accounts(signal) {
      let page: AccountId[] = []
      for await (const { account } of files()) {
        signal?.throwIfAborted()
        page.push(account)
        if (page.length === pageSize) {
          yield page
          page = []
        }
      }
      if (page.length) yield page
    },
    async migrate(signal) {
      const started = Date.now()
      const log = opts.log ?? (() => {})
      const every = opts.progressEvery ?? 1000
      let from = SCHEMA_VERSION
      let total = 0
      let migrated = 0
      for await (const { account, file } of files()) {
        signal?.throwIfAborted()
        total++
        if (open.has(account) || peekVersion(file) === SCHEMA_VERSION) continue
        try {
          const db = openAccountDb(file, opts)
          try {
            from = Math.min(from, migrateDb(db))
          } finally {
            db.close()
          }
        } catch (err) {
          throw migrationError(file, err)
        }
        migrated++
        if (migrated % every === 0) log(`${migrated} account stores migrated so far`)
      }
      if (migrated)
        log(`migrated ${migrated} of ${total} account stores to schema ${SCHEMA_VERSION} in ${Date.now() - started} ms`)
      return { from, to: SCHEMA_VERSION }
    },
    stats() {
      const total = { commits: 0, calls: 0 }
      for (const o of open.values()) {
        total.commits += o.gc.stats.commits
        total.calls += o.gc.stats.calls
      }
      return total
    },
    syncFile: (file) =>
      rounds
        ? rounds.join(
            () => true,
            () => fsyncFile(file),
          )
        : fsyncFile(file),
    checkpointFile,
    groupware,
    files: filesDriver,
    async close() {
      for (const account of [...open.keys()]) await close(account)
      for (const db of checkpointed.values()) db.close()
      checkpointed.clear()
    },
  }
  return mailDriver
}
