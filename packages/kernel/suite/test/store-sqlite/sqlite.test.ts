import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { AccountId, MailboxId } from 'haraka/core'
import { createMemoryBlobStore, DEFAULT_GROUPWARE_DEFAULTS, StoreError } from '#store'
import {
  accountFile,
  createSqliteDriver,
  createStoreClient,
  decode,
  encode,
  fromWire,
  CommitRounds,
  GroupCommit,
  migrateDb,
  parseStoreProcessArgs,
  runStoreProcess,
  SCHEMA_VERSION,
  SQLITE_CAPABILITIES,
  SqliteGroupwareTables,
  serveDriver,
  shardOf,
  startStoreProcesses,
  toWire,
} from '#store-sqlite'
import { bounded, waitFor } from '@haraka/testing'
import { ALICE, boxId, collect, input, message, ORIGIN, service } from '../../../../../conformance/store/kit.ts'

const code = (c: string) => (err: unknown) => err instanceof StoreError && err.code === c
const tmp = (p = 'h4t-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const INIT = { mailboxes: [{ name: 'INBOX', specialUse: [] }] }

/** These tests SIGKILL store processes; a killed child with NODE_V8_COVERAGE can leave an empty coverage file. */
async function withoutChildCoverage(fn: () => Promise<void>): Promise<void> {
  const saved = process.env.NODE_V8_COVERAGE
  delete process.env.NODE_V8_COVERAGE
  try {
    await fn()
  } finally {
    if (saved !== undefined) process.env.NODE_V8_COVERAGE = saved
  }
}

describe('store-sqlite driver', () => {
  it('stores an account whose name is too long for a hex file name under its hash', async () => {
    const dir = tmp()
    const d = createSqliteDriver({ dir })
    const long = `${'a'.repeat(64)}@${'b'.repeat(120)}.example.com` as AccountId
    await d.createAccount(long, INIT)
    await d.createAccount(ALICE, INIT)
    await (await d.open(long)).setSubscribed('INBOX', false)
    assert.deepEqual(await (await d.open(long)).subscriptions(), [])
    assert.deepEqual((await collect(d.accounts())).flat().sort(), [long, ALICE].sort())
    await d.deleteAccount(long)
    assert.deepEqual((await collect(d.accounts())).flat(), [ALICE])
    await d.close()
    fs.rmSync(dir, { recursive: true })
  })

  it('keeps at most maxOpenAccounts files open and reopens an idle one on its next call', async () => {
    const dir = tmp()
    const d = createSqliteDriver({ dir, maxOpenAccounts: 2, fullfsync: true })
    const names = Array.from({ length: 12 }, (_, i) => `u${i}` as AccountId)
    for (const a of names) await d.createAccount(a, INIT)
    const fds = () => fs.readdirSync('/dev/fd').length
    const before = fds()
    const drivers = await Promise.all(names.map((a) => d.open(a)))
    // all at once: every account is busy while the others open, so none can close yet
    await Promise.all(drivers.map((x) => x.setSubscribed('INBOX', false)))
    for (const x of drivers) assert.deepEqual(await x.subscriptions(), [])
    assert.ok(fds() - before < names.length, `${fds() - before} more descriptors for ${names.length} accounts`)
    await d.close()
    fs.rmSync(dir, { recursive: true })
  })

  it('reopens an account whose WAL fsync failed once its calls have settled', {
    skip: process.getuid?.() === 0 && 'root opens any file',
  }, async () => {
    const dir = tmp()
    const d = createSqliteDriver({ dir, fullfsync: true })
    await d.createAccount(ALICE, INIT)
    const a = await d.open(ALICE)
    await a.subscriptions()
    const wal = `${accountFile(dir, ALICE)}-wal`
    fs.chmodSync(wal, 0o000)
    await assert.rejects(a.setSubscribed('INBOX', false), /fsync failed/)
    fs.chmodSync(wal, 0o600)
    await a.setSubscribed('INBOX', false)
    assert.deepEqual(await a.subscriptions(), [])
    await d.close()
    fs.rmSync(dir, { recursive: true })
  })

  it('migrates files, refuses newer ones and reports a failed migration', async () => {
    const dir = tmp()
    const d = createSqliteDriver({ dir, fullfsync: true })
    await d.createAccount(ALICE, INIT)
    await d.createAccount('bob' as AccountId, INIT)
    await d.open(ALICE)
    assert.deepEqual(await d.migrate(), { from: SCHEMA_VERSION, to: SCHEMA_VERSION })
    assert.equal(d.stats().calls, 0)
    await d.close()
    const newer = new DatabaseSync(accountFile(dir, 'bob' as AccountId))
    newer.exec('PRAGMA user_version = 99')
    newer.close()
    await assert.rejects(createSqliteDriver({ dir }).open('bob' as AccountId), code('STORE_SCHEMA'))
    const broken = accountFile(dir, 'carol' as AccountId)
    fs.mkdirSync(path.dirname(broken), { recursive: true })
    const v0 = new DatabaseSync(broken)
    v0.exec('CREATE TABLE account (x)')
    v0.close()
    await assert.rejects(createSqliteDriver({ dir }).migrate(), code('STORE_SCHEMA'))
    fs.rmSync(dir, { recursive: true })
  })

  it('lists only account files of its shard and ignores leftovers; signals stop every call', async () => {
    const dir = tmp()
    assert.deepEqual(await collect(createSqliteDriver({ dir: path.join(dir, 'missing') }).accounts()), [])
    const d = createSqliteDriver({ dir, pageSize: 2 })
    for (const a of ['a', 'b', 'c']) await d.createAccount(a as AccountId, INIT)
    fs.mkdirSync(path.join(dir, 'not-a-shard'))
    fs.writeFileSync(`${accountFile(dir, 'a' as AccountId)}.tmp`, '')
    assert.deepEqual((await collect(d.accounts())).toSorted(), ['a', 'b', 'c'])
    const mine = createSqliteDriver({ dir, owns: (a) => a === 'b' })
    assert.deepEqual(await collect(mine.accounts()), ['b'])
    await assert.rejects(mine.open('a' as AccountId), code('STORE_UNAVAILABLE'))
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(d.open('a' as AccountId, ac.signal))
    await assert.rejects(d.createAccount('z' as AccountId, INIT, ac.signal))
    await assert.rejects(d.deleteAccount('a' as AccountId, ac.signal))
    await assert.rejects(collect(d.accounts(ac.signal)))
    await assert.rejects(d.migrate(ac.signal))
    await assert.rejects(d.createAccount('a' as AccountId, INIT), code('STORE_EXISTS'))
    await d.deleteAccount('a' as AccountId)
    await assert.rejects(d.open('a' as AccountId), code('STORE_NO_MAILBOX'))
    await d.close()
    fs.rmSync(dir, { recursive: true })
  })

  it('verify reports SQLite integrity and foreign-key problems', async () => {
    const dir = tmp()
    const d = createSqliteDriver({ dir })
    await d.createAccount(ALICE, INIT)
    const db = new DatabaseSync(accountFile(dir, ALICE))
    db.exec("PRAGMA foreign_keys = OFF; INSERT INTO acl VALUES ('nope', 'bob', 'l')")
    db.exec("PRAGMA ignore_check_constraints = ON; INSERT INTO account VALUES (2, 'x', 0, 0, 1, 1, 0, 0)")
    db.close()
    const codes = (await (await d.open(ALICE)).verify()).problems.map((p) => p.code)
    assert.ok(codes.includes('sqlite-integrity') && codes.includes('sqlite-foreign-key'), `${codes}`)
    await d.close()
    fs.rmSync(dir, { recursive: true })
  })
})

describe('groupware tables', () => {
  it('parse the stored form of an object only when it is read', () => {
    const d = new DatabaseSync(':memory:')
    migrateDb(d)
    d.exec(`INSERT INTO gw_collection (id, kind, name, props, sync_token, created_token)
      VALUES ('c', 'addressbook', 'n', '{}', 1, 1)`)
    const insert = d.prepare(`INSERT INTO gw_object (id, collection, name, uid, floating, etag, content_type, data,
      parsed, modseq, created_token) VALUES (?, 'c', ?, ?, 0, ?, 'text/vcard', x'00', ?, 1, 1)`)
    insert.run('o1', 'a.vcf', 'u1', '"e1"', '{"kind":"addressbook"}')
    insert.run('o2', 'b.vcf', 'u2', '"e2"', '{damaged')
    const [good, bad] = new SqliteGroupwareTables(d).objects('c' as never, null, '', 10)
    assert.deepEqual([good?.etag, bad?.etag], ['"e1"', '"e2"'])
    assert.equal(good?.parsed.kind, 'addressbook')
    assert.equal(good?.parsed, good?.parsed)
    assert.throws(() => bad?.parsed, SyntaxError)
    d.close()
  })
})

describe('group commit', () => {
  const db = () => {
    const d = new DatabaseSync(':memory:')
    d.exec(
      'CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED)',
    )
    d.exec('PRAGMA foreign_keys = ON')
    return d
  }
  it('commits calls of one window together and resolves them after COMMIT', async () => {
    const d = db()
    const gc = new GroupCommit(d, 5)
    const all = await Promise.all(
      [1, 2, 3].map((n) => gc.run(() => d.prepare('INSERT INTO p VALUES (?)').run(n).changes)),
    )
    assert.deepEqual(all, [1, 1, 1])
    assert.deepEqual(gc.stats, { commits: 1, calls: 3 })
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(gc.run(() => 1, ac.signal))
    await assert.rejects(
      gc.run(() => {
        throw new Error('call failed')
      }),
      /call failed/,
    )
    gc.flush()
    gc.flush()
  })
  it('a failed COMMIT rejects every call of the group', async () => {
    const d = db()
    const gc = new GroupCommit(d)
    const bad = gc.run(() => d.exec('INSERT INTO c VALUES (42)'))
    const other = gc.run(() => 7)
    await assert.rejects(bad, code('STORE_UNAVAILABLE'))
    await assert.rejects(other, code('STORE_UNAVAILABLE'))
    assert.equal(d.isTransaction, false)
    const gone = gc.run(() => d.exec('COMMIT'))
    await assert.rejects(gone, code('STORE_UNAVAILABLE'))
  })
  it('with rounds, resolves a group only after its sync and fills the next group meanwhile', async () => {
    const d = db()
    const syncs: (() => void)[] = []
    const rounds = new CommitRounds()
    const gc = new GroupCommit(d, 0, { rounds, sync: () => new Promise<void>((resolve) => syncs.push(resolve)) })
    const insert = (n: number) => gc.run(() => d.prepare('INSERT INTO p VALUES (?)').run(n).changes)
    const resolved: number[] = []
    const first = insert(1).then(() => resolved.push(1))
    await waitFor(() => syncs.length > 0, 'a sync')
    const rest = [2, 3, 4].map((n) => insert(n).then(() => resolved.push(n)))
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    assert.deepEqual(resolved, [], 'nothing resolves before its sync')
    assert.equal(syncs.length, 1, 'the second group waits for the round in flight')
    syncs.shift()?.()
    await first
    await waitFor(() => syncs.length > 0, 'a sync')
    assert.deepEqual(resolved, [1])
    syncs.shift()?.()
    await Promise.all(rest)
    assert.deepEqual(gc.stats, { commits: 2, calls: 4 })
    const late = insert(5)
    const drained = gc.drain()
    await waitFor(() => syncs.length > 0, 'a sync')
    syncs.shift()?.()
    await drained
    assert.equal(await late, 1)
    assert.equal(d.isTransaction, false)
  })
  it('a round commits the groups of every file that closed together and syncs them together', async () => {
    const rounds = new CommitRounds()
    let syncing = 0
    let most = 0
    const sync = async () => {
      most = Math.max(most, ++syncing)
      await new Promise((r) => setTimeout(r, 5))
      syncing--
    }
    const files = [db(), db(), db()]
    const gcs = files.map((d) => new GroupCommit(d, 0, { rounds, sync }))
    await Promise.all(gcs.map((gc, i) => gc.run(() => (files[i] as DatabaseSync).exec('INSERT INTO p VALUES (1)'))))
    assert.equal(most, 3)
    const bad = files[0] as DatabaseSync
    const failing = (gcs[0] as GroupCommit).run(() => bad.exec('INSERT INTO c VALUES (42)'))
    await assert.rejects(failing, code('STORE_UNAVAILABLE'))
  })
  it('with rounds, a failed COMMIT leaves later reads and drain free to settle', async () => {
    const d = db()
    const gc = new GroupCommit(d, 0, { rounds: new CommitRounds(), sync: async () => {} })
    await assert.rejects(
      gc.run(() => d.exec('INSERT INTO c VALUES (42)')),
      code('STORE_UNAVAILABLE'),
    )
    assert.equal(
      await bounded(
        gc.read(() => 3),
        'a read after a failed COMMIT',
      ),
      3,
    )
    await bounded(gc.drain(), 'drain after a failed COMMIT')
  })
  it('a failed sync rejects its group and every later call', async () => {
    const d = db()
    const gc = new GroupCommit(d, 0, { rounds: new CommitRounds(), sync: () => Promise.reject(new Error('EIO')) })
    await assert.rejects(
      gc.run(() => 1),
      code('STORE_UNAVAILABLE'),
    )
    await assert.rejects(
      gc.run(() => 2),
      /fsync failed/,
    )
    await assert.rejects(
      gc.read(() => 3),
      /fsync failed/,
    )
    await gc.drain()
  })
  it('idle reads bypass group commit, while reads during a write group or in-flight sync wait for durability', async () => {
    const d = db()
    const syncs: (() => void)[] = []
    const rounds = new CommitRounds()
    const gc = new GroupCommit(d, 0, { rounds, sync: () => new Promise<void>((resolve) => syncs.push(resolve)) })
    // Idle read runs directly without opening a write commit
    assert.equal(await gc.read(() => (d.prepare('SELECT count(*) AS n FROM p').get() as { n: number }).n), 0)
    assert.deepEqual(gc.stats, { commits: 0, calls: 0 })
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(gc.read(() => 1, ac.signal))
    await assert.rejects(
      gc.read(() => {
        throw new Error('read failed')
      }),
      /read failed/,
    )
    // Start a write; a read arriving during the open group joins it and resolves only after sync
    let readDone = false
    const write = gc.run(() => d.prepare('INSERT INTO p VALUES (1)').run().changes)
    const duringGroup = gc
      .read(() => (d.prepare('SELECT count(*) AS n FROM p').get() as { n: number }).n)
      .then((n) => {
        readDone = true
        return n
      })
    await waitFor(() => syncs.length > 0, 'a sync')
    // Now the group is committed but its sync is still pending; a new read must wait for the pending sync
    let afterCommitDone = false
    const duringSync = gc
      .read(() => (d.prepare('SELECT count(*) AS n FROM p').get() as { n: number }).n)
      .then((n) => {
        afterCommitDone = true
        return n
      })
    await new Promise((r) => setImmediate(r))
    assert.equal(readDone, false)
    assert.equal(afterCommitDone, false)
    syncs.shift()?.()
    assert.equal(await write, 1)
    assert.equal(await duringGroup, 1)
    assert.equal(await duringSync, 1)
    // Back to idle: read bypasses again
    assert.equal(await gc.read(() => (d.prepare('SELECT count(*) AS n FROM p').get() as { n: number }).n), 1)
    assert.equal(gc.stats.commits, 1)
    await gc.drain()
  })
  it('SqliteTables evicts oldest cached search statement at capacity and fast-paths common flags', async () => {
    const { SqliteTables } = await import('../../src/store-sqlite/tables.ts')
    const { migrateDb } = await import('../../src/store-sqlite/driver.ts')
    const d = new DatabaseSync(':memory:')
    migrateDb(d)
    d.prepare(
      'INSERT INTO account (id, name, modseq, uidvalidity, trimmed_below, next_mailbox, storage, messages) VALUES (1, ?, 0, 0, 1, 1, 0, 0)',
    ).run('a')
    const tables = new SqliteTables(d, 2)
    tables.putMailbox({
      id: '1' as MailboxId,
      name: 'INBOX',
      specialUse: [],
      uidValidity: 1,
      uidNext: 2,
      highestModseq: 1n,
      modseq: 1n,
      sortOrder: 0,
    })
    // Trigger 3 distinct search SQL shapes to exercise LRU hit + eviction at capacity 2
    tables.search('1' as MailboxId, { key: 'all' }, 0, 10)
    tables.search('1' as MailboxId, { key: 'all' }, 0, 10)
    tables.search('1' as MailboxId, { key: 'flag', flag: '\\Seen', present: true }, 0, 10)
    tables.search('1' as MailboxId, { key: 'flag', flag: '\\Deleted', present: false }, 0, 10)
    d.close()
  })
})

describe('RPC', () => {
  it('codec round-trips bigint, bytes, UID arrays and maps; errors keep their code', () => {
    const v = {
      m: 12345678901234567890n,
      b: new Uint8Array([1, 2]),
      u: Uint32Array.from([1, 4294967295]),
      q: new Map([['a', 1]]),
    }
    assert.deepEqual(decode(encode(v)), v)
    const nested = { a: [1n, { u: new Map([['k', [2n]]]) }], d: new Date(0), skip: undefined, n: null }
    assert.equal(
      encode(nested),
      '{"a":[{"$b":"1"},{"u":{"$m":[["k",[{"$b":"2"}]]]}}],"d":"1970-01-01T00:00:00.000Z","n":null}',
    )
    assert.deepEqual(decode(encode(nested)), {
      a: [1n, { u: new Map([['k', [2n]]]) }],
      d: '1970-01-01T00:00:00.000Z',
      n: null,
    })
    const proto = decode('{"__proto__":{"$b":"3"},"x":{"y":1}}') as Record<string, unknown>
    assert.equal(Object.getOwnPropertyDescriptor(proto, '__proto__')?.value, 3n)
    assert.equal(Object.getPrototypeOf(proto), Object.prototype)
    assert.deepEqual(toWire(new StoreError('STORE_EXISTS', 'x')), {
      code: 'STORE_EXISTS',
      message: 'x',
      temporary: false,
    })
    assert.deepEqual(toWire(new Error('y')), { code: 'STORE_UNAVAILABLE', message: 'y', temporary: true })
    assert.deepEqual(toWire('z'), { code: 'STORE_UNAVAILABLE', message: 'z', temporary: true })
    assert.equal(fromWire({ code: 'STORE_LIMIT', message: 'm', temporary: true }).temporary, true)
    assert.equal(shardOf(ALICE, 1), 0)
  })

  it('codec round-trips plain objects whose keys look like tags', () => {
    // JSCalendar keywords and JSContact ids are user keys: CATEGORIES:$m or PROP-ID=$b
    const v = {
      keywords: { $b: true, $m: true, $u8: true, $u32: true, $o: true },
      emails: { $b: { address: 'a@b', n: 1n } },
      list: [{ $m: [1] }],
    }
    assert.deepEqual(decode(encode(v)), v)
  })

  it('a mail deleteAccount also forgets the groupware driver of the closed file', async () => {
    const dir = tmp()
    const socket = path.join(dir, 's.sock')
    const driver = createSqliteDriver({ dir })
    const server = await serveDriver(driver, socket)
    const client = createStoreClient({ sockets: [socket], capabilities: SQLITE_CAPABILITIES })
    try {
      await client.createAccount(ALICE, INIT)
      await client.groupware.open(ALICE, DEFAULT_GROUPWARE_DEFAULTS)
      await client.deleteAccount(ALICE)
      await client.createAccount(ALICE, INIT)
      const gw = await client.groupware.open(ALICE, null)
      assert.deepEqual(await gw.collections('calendar'), [])
    } finally {
      await client.close()
      await new Promise((r) => server.close(r))
      await driver.close()
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('refuses an unknown gw.* or blob.* method instead of deleting or sweeping', async () => {
    const dir = tmp()
    const socket = path.join(dir, 's.sock')
    const driver = createSqliteDriver({ dir })
    const blobs = createMemoryBlobStore()
    const server = await serveDriver(driver, socket, { blobs })
    const net = await import('node:net')
    const { FrameReader } = await import('../../src/store-sqlite/rpc.ts')
    const ask = (json: string) =>
      new Promise<string>((resolve, reject) => {
        const c = net.connect(socket)
        const frames = new FrameReader()
        c.on('data', (chunk: Buffer) =>
          frames.push(chunk, (h) => {
            c.destroy()
            resolve(h)
          }),
        )
        c.once('error', reject)
        const head = Buffer.alloc(8)
        head.writeUInt32BE(Buffer.byteLength(json), 0)
        c.write(Buffer.concat([head, Buffer.from(json)]))
      })
    try {
      await driver.createAccount(ALICE, INIT)
      const gw = await driver.groupware.open(ALICE, DEFAULT_GROUPWARE_DEFAULTS)
      const before = await gw.collections('calendar')
      assert.match(await ask(`{"id":1,"a":null,"m":"gw.deleteAcount","p":["${ALICE}"]}`), /unknown RPC method/)
      assert.deepEqual(await gw.collections('calendar'), before)
      assert.match(await ask('{"id":2,"a":null,"m":"blob.sweeep","p":[[],0]}'), /unknown RPC method/)
    } finally {
      await new Promise((r) => server.close(r))
      await driver.close()
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('fails only the request or reply that cannot be decoded, not the connection', async () => {
    const dir = tmp()
    const socket = path.join(dir, 's.sock')
    const driver = createSqliteDriver({ dir })
    const server = await serveDriver(driver, socket)
    const net = await import('node:net')
    const { FrameReader } = await import('../../src/store-sqlite/rpc.ts')
    const frame = (json: string) => {
      const head = Buffer.alloc(8)
      head.writeUInt32BE(Buffer.byteLength(json), 0)
      return Buffer.concat([head, Buffer.from(json)])
    }
    try {
      const replies = await new Promise<string[]>((resolve, reject) => {
        const got: string[] = []
        const c = net.connect(socket)
        const frames = new FrameReader()
        c.on('data', (chunk: Buffer) =>
          frames.push(chunk, (h) => {
            got.push(h)
            if (got.length === 2) {
              c.destroy()
              resolve(got)
            }
          }),
        )
        c.once('error', reject)
        c.once('close', () => reject(new Error(`connection closed after ${got.length} replies`)))
        c.write(frame('{"id":1,"a":null,"m":"migrate","p":[{"$b":"x"}]}'))
        c.write(frame('{"id":2,"a":null,"m":"migrate","p":[]}'))
      })
      const [bad, good] = replies.map((h) => JSON.parse(h) as { id: number; err?: unknown; ok?: unknown })
      assert.equal(bad?.id, 1)
      assert.ok(bad?.err)
      assert.equal(good?.id, 2)
      assert.ok(good?.ok)
    } finally {
      await new Promise((r) => server.close(r))
      await driver.close()
    }

    const fake = path.join(dir, 'fake.sock')
    const answers = ['{"$b":"x"}', 'null']
    const fakeServer = net.createServer((s) => {
      const frames = new FrameReader()
      s.on('data', (chunk: Buffer) =>
        frames.push(chunk, (h) => {
          const { id } = JSON.parse(h) as { id: number }
          s.write(frame(`{"id":${id},"ok":${answers.shift()}}`))
        }),
      )
    })
    await new Promise<void>((r) => fakeServer.listen(fake, r))
    const client = createStoreClient({ sockets: [fake], capabilities: SQLITE_CAPABILITIES })
    try {
      await assert.rejects(client.createAccount(ALICE, INIT), code('STORE_UNAVAILABLE'))
      assert.equal(await client.createAccount(ALICE, INIT), null)
    } finally {
      await client.close()
      await new Promise((r) => fakeServer.close(r))
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('streams pages on demand, reports stream errors and cancels abandoned streams', async () => {
    const dir = tmp()
    const socket = path.join(dir, 's.sock')
    const driver = createSqliteDriver({ dir, pageSize: 1 })
    const server = await serveDriver(driver, socket)
    const client = createStoreClient({ sockets: [socket], capabilities: SQLITE_CAPABILITIES })
    const svc = service({ driver: client, blobs: createMemoryBlobStore() })
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    await store.append(inbox, await Promise.all([1, 2, 3].map((n) => input(store, message(n)))), ORIGIN)
    const d = await client.open(ALICE)
    for await (const page of d.meta(inbox, { ranges: [[1, 3]] }, ['flags'])) {
      assert.equal(page.length, 1)
      break
    }
    await assert.rejects(
      collect(d.meta('nope' as MailboxId, { ranges: [[1, 3]] }, ['flags'])),
      code('STORE_NO_MAILBOX'),
    )
    const ac = new AbortController()
    const it = d.changedUids(inbox, 0n, ac.signal)[Symbol.asyncIterator]()
    await it.next()
    ac.abort()
    await assert.rejects(it.next())
    assert.equal((await d.status(inbox)).messages, 3)
    const left = d.meta(inbox, { ranges: [[1, 3]] }, ['flags'])[Symbol.asyncIterator]()
    await left.next()
    await client.close()
    await new Promise((r) => server.close(r))
    await driver.close()
    const dead = createStoreClient({ sockets: [socket], capabilities: SQLITE_CAPABILITIES, connectTimeoutMs: 50 })
    await assert.rejects(dead.open(ALICE), code('STORE_UNAVAILABLE'))
    fs.rmSync(dir, { recursive: true })
  })
})

describe('store processes', () => {
  it('parses its arguments', () => {
    assert.deepEqual(
      parseStoreProcessArgs([
        '--dir',
        'd',
        '--socket',
        's',
        '--group-commit-ms',
        '2',
        '--page-size',
        '9',
        '--fullfsync',
        '--no-fsync',
        '--max-message-size',
        '1000',
      ]),
      {
        dir: path.resolve('d'),
        socket: path.resolve('s'),
        index: 0,
        count: 1,
        groupCommitMs: 2,
        pageSize: 9,
        fullfsync: true,
        fsync: false,
        maxMessageSize: 1000,
      },
    )
    assert.throws(() => parseStoreProcessArgs(['--dir', 'd']), /usage/)
  })

  it('exits when the process that forked it goes away', async () => {
    const { fork } = await import('node:child_process')
    const dir = tmp()
    const child = fork(
      path.join(import.meta.dirname, '..', '..', 'src', 'store-sqlite', 'process.ts'),
      ['--dir', dir, '--socket', path.join(dir, 's.sock')],
      { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] },
    )
    try {
      await bounded(once(child, 'message'), 'the store process ready message')
      const exited = once(child, 'exit')
      child.disconnect()
      assert.equal((await bounded(exited, 'the store process exit'))[0], 0)
    } finally {
      child.kill('SIGKILL')
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs in process with a group-commit window, restricts socket permissions and guards RPC frames/methods', async () => {
    const dir = tmp()
    const sock = path.join(dir, 's.sock')
    const stop = await runStoreProcess({
      dir,
      socket: sock,
      index: 0,
      count: 1,
      groupCommitMs: 1,
      fullfsync: true,
    })
    try {
      assert.equal(fs.statSync(sock).mode & 0o777, 0o600)
      const { FrameReader } = await import('../../src/store-sqlite/rpc.ts')
      const reader = new FrameReader(64)
      const bad = Buffer.alloc(8)
      bad.writeUInt32BE(100, 0)
      bad.writeUInt32BE(0, 4)
      assert.throws(() => reader.push(bad, () => undefined), /frame too large/)
      // Unknown or prototype method name over the socket must return an RPC error, not invoke inherited Object methods.
      const net = await import('node:net')
      const reply = await new Promise<string>((resolve, reject) => {
        const client = net.connect(sock)
        const frames = new FrameReader()
        client.on('data', (c: Buffer) => {
          frames.push(c, (h) => {
            client.destroy()
            resolve(h)
          })
        })
        client.once('error', reject)
        const payload = Buffer.from(JSON.stringify({ id: 1, a: null, m: 'constructor', p: [] }))
        const head = Buffer.alloc(8)
        head.writeUInt32BE(payload.length, 0)
        head.writeUInt32BE(0, 4)
        client.write(Buffer.concat([head, payload]))
      })
      assert.match(reply, /"err"/)
    } finally {
      await stop()
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('fails the calls in flight when a store process sends an oversized frame', async () => {
    const dir = tmp()
    const sock = path.join(dir, 's.sock')
    const net = await import('node:net')
    const server = net.createServer((s) => {
      const head = Buffer.alloc(8)
      head.writeUInt32BE(0xffff_fff0, 0)
      s.on('data', () => s.write(head))
    })
    await new Promise<void>((r) => server.listen(sock, r))
    const client = createStoreClient({ sockets: [sock], capabilities: SQLITE_CAPABILITIES })
    try {
      await assert.rejects(client.createAccount(ALICE, INIT), code('STORE_UNAVAILABLE'))
    } finally {
      await client.close()
      await new Promise((r) => server.close(r))
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('a killed store process is restarted; calls in flight fail, the next ones reconnect', () =>
    withoutChildCoverage(async () => {
      const root = tmp()
      const procs = await startStoreProcesses({
        dir: path.join(root, 'm'),
        socketDir: path.join(root, 's'),
        count: 2,
        groupCommitMs: 1,
      })
      const client = procs.client()
      const svc = service({ driver: client, blobs: createMemoryBlobStore() })
      await svc.ensureAccount(ALICE)
      const store = await svc.open(ALICE)
      const inbox = await boxId(store, 'INBOX')
      await store.append(inbox, [await input(store, message(1))], ORIGIN)
      const victim = procs.children()[shardOf(ALICE, 2)]
      victim?.kill('SIGKILL')
      await new Promise((r) => victim?.once('exit', r))
      await procs.ready()
      assert.equal((await store.status(inbox)).messages, 1)
      assert.notEqual(procs.children()[shardOf(ALICE, 2)], victim)
      await client.close()
      await procs.close()
      await procs.close()
      fs.rmSync(root, { recursive: true })
    }))

  it('fails when a store process cannot start; without restart a dead one stays dead', () =>
    withoutChildCoverage(async () => {
      const root = tmp()
      await assert.rejects(
        startStoreProcesses({ dir: path.join(root, 'm'), socketDir: path.join(root, 'x'.repeat(120)), count: 1 }),
        /exited \(1\) before ready/,
      )
      fs.writeFileSync(path.join(root, 'file'), '')
      await assert.rejects(
        startStoreProcesses({ dir: path.join(root, 'm'), socketDir: path.join(root, 'file', 'x'), count: 1 }),
      )
      const procs = await startStoreProcesses({
        dir: path.join(root, 'm'),
        socketDir: path.join(root, 's2'),
        count: 1,
        restart: false,
      })
      const only = procs.children()[0]
      only?.kill('SIGKILL')
      await new Promise((r) => only?.once('exit', r))
      assert.equal(procs.children()[0], only)
      await procs.close()
      fs.rmSync(root, { recursive: true })
    }))
})
