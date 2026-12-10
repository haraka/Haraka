import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type AccountId, retryBusy } from '@haraka/core'
import { GroupwareError } from '@haraka/groupware'
import {
  type AccountDriver,
  type AccountOpenOptions,
  type DriverCapabilities,
  type EngineOptions,
  engineDriver,
  engineGroupwareDriver,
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
} from '@haraka/store'
import { CommitRounds, GroupCommit, type GroupCommitStats } from './group-commit.ts'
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

/** `<dir>/<2 hex of sha256>/<hex of the name>.sqlite`: reversible and safe on case-insensitive file systems. */
export function accountFile(dir: string, account: AccountId): string {
  return path.join(dir, accountHash(account).slice(0, 2), `${Buffer.from(account).toString('hex')}.sqlite`)
}

interface Open {
  readonly db: DatabaseSync
  readonly gc: GroupCommit
  readonly engine: StoreEngine
  readonly gw: SqliteGroupwareTables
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

/** fsync of an account's WAL on libuv's thread pool (F_FULLFSYNC on macOS). The WAL exists while the file is open. */
function walSyncer(file: string): { sync(): Promise<void>; close(): Promise<void> } {
  let handle: fs.promises.FileHandle | null = null
  return {
    async sync() {
      handle ??= await fs.promises.open(`${file}-wal`, 'r+')
      await handle.sync()
    },
    async close() {
      await handle?.close()
      handle = null
    },
  }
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
  // one open per blob batch: microseconds next to the F_FULLFSYNC, and no handle outlives its segment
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

  const get = (account: AccountId): Open => {
    const cached = open.get(account)
    if (cached) return cached
    const file = accountFile(opts.dir, account)
    if (!fs.existsSync(file)) throw new StoreError('STORE_NO_MAILBOX', `account ${account} does not exist`)
    const db = openAccountDb(file, opts)
    migrateDb(db)
    // checkpoint_fullfsync stays on: a checkpoint must reach the platter before the WAL it copied is reused.
    // NORMAL: COMMIT only writes the WAL; GroupCommit fsyncs it before any call of the group resolves.
    const wal = rounds ? walSyncer(file) : null
    if (wal) db.exec('PRAGMA synchronous = NORMAL')
    const gc = new GroupCommit(
      db,
      opts.groupCommitMs ?? 2,
      wal ? { rounds: rounds as CommitRounds, sync: wal.sync } : undefined,
    )
    const tables = new SqliteTables(db)
    const entry: Open = {
      db,
      gc,
      engine: new StoreEngine(account, tables, opts),
      gw: new SqliteGroupwareTables(db),
      async close() {
        await gc.drain()
        await wal?.close()
        tables.clearCache()
        db.close()
      },
    }
    open.set(account, entry)
    return entry
  }

  const accountDriver = (account: AccountId, o: Open, scope?: AccountOpenOptions): AccountDriver => {
    const base = engineDriver(o.engine, {
      run: (fn, signal) => o.gc.run(fn, signal),
      runRead: (fn, signal) => o.gc.read(fn, signal),
      pageSize,
      ...userScope(scope),
    })
    return {
      ...base,
      async verify(signal) {
        const report = await base.verify(signal)
        const problems: VerifyReport['problems'][number][] = [...report.problems]
        const integrity = await o.gc.read(
          () => o.db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[],
          signal,
        )
        for (const r of integrity)
          if (r.integrity_check !== 'ok')
            problems.push({ code: 'sqlite-integrity', detail: `${account}: ${r.integrity_check}` })
        const fk = await o.gc.read(() => o.db.prepare('PRAGMA foreign_key_check').all(), signal)
        if (fk.length) problems.push({ code: 'sqlite-foreign-key', detail: `${account}: ${JSON.stringify(fk)}` })
        return { ok: problems.length === 0, problems }
      },
    }
  }

  const close = async (account: AccountId) => {
    const o = open.get(account)
    if (!o) return
    open.delete(account)
    await o.close()
  }

  async function* files(): AsyncGenerator<{ account: AccountId; file: string }> {
    if (!fs.existsSync(opts.dir)) return
    for (const shard of (await fs.promises.readdir(opts.dir)).sort()) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue
      for (const name of (await fs.promises.readdir(path.join(opts.dir, shard))).sort()) {
        const m = /^([0-9a-f]*)\.sqlite$/.exec(name)
        if (!m) continue
        const account = Buffer.from(m[1] as string, 'hex').toString() as AccountId
        if (owns(account)) yield { account, file: path.join(opts.dir, shard, name) }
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
    (o: Open): GroupwareRunner =>
    (step, mode, signal) =>
      (mode === 'read'
        ? o.gc.read(() => runSync(step(), o.gw), signal)
        : o.gc.run(() => o.gw.atomic(() => runSync(step(), o.gw)), signal)
      ).catch((err: unknown) => {
        throw groupwareError(err)
      })
  const groupware: GroupwareDriver = {
    name: 'sqlite',
    async open(account, defaults, signal) {
      signal?.throwIfAborted()
      const run = gwRunner(gwOpen(account))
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
      let from = SCHEMA_VERSION
      for await (const { account, file } of files()) {
        signal?.throwIfAborted()
        if (open.has(account)) continue
        const db = openAccountDb(file, opts)
        try {
          from = Math.min(from, migrateDb(db))
        } finally {
          db.close()
        }
      }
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
    async close() {
      for (const account of [...open.keys()]) await close(account)
      for (const db of checkpointed.values()) db.close()
      checkpointed.clear()
    },
  }
  return mailDriver
}
