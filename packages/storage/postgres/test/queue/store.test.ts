import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { createLogger, type QueueId } from 'haraka/core'
import type { Destination, Lease, QueueItem } from 'haraka/queue'
import { waitFor } from '@haraka/testing'
import pg from 'pg'
import {
  delivered,
  EventLog,
  readBody,
  remote,
  request,
  type TestClock,
} from '../../../../../conformance/server/queue/kit.ts'
import {
  createPostgresQueueStore,
  destKey,
  MIGRATIONS,
  type PostgresQueueStore,
  type PostgresQueueStoreOptions,
  SCHEMA_VERSION,
} from '../../src/queue/index.ts'
import { checkQueuePg } from './fixtures/check.ts'
import { freshQueue, type QueueRef, queueDb, sql } from './fixtures/db.ts'

const db = queueDb()
after(() => db.stop())

async function withQueue(fn: (ref: QueueRef) => Promise<void>): Promise<void> {
  const ref = await freshQueue(await db.url())
  try {
    await fn(ref)
  } finally {
    await ref.destroy()
  }
}

async function open(ref: QueueRef, opts: Partial<PostgresQueueStoreOptions> = {}): Promise<PostgresQueueStore> {
  const store = createPostgresQueueStore({ url: ref.url, schema: ref.schema, dir: ref.dir, ...opts })
  await store.opened
  return store
}

/**
 * A clock that moves only when the test advances it. With the wall clock, an enqueue slower than the hold (a body fsync
 * under load) queues the item already due, so it is ready at once and never waits for a wake.
 */
function frozenClock(): TestClock {
  let now = Date.now()
  return {
    now: () => now,
    monotonic: () => now,
    advance: (ms) => {
      now += ms
    },
  }
}

/** A signal that is aborted at its second `throwIfAborted`: after the store has claimed, before it returns. */
function abortedAfterClaim(): AbortSignal {
  const ac = new AbortController()
  let calls = 0
  ac.signal.throwIfAborted = () => {
    if (++calls < 2) return
    ac.abort()
    throw ac.signal.reason
  }
  return ac.signal
}

const logTo = (lines: string[]) =>
  createLogger(
    { sinks: [{ format: 'json', write: (r) => void lines.push(`${r.level} ${r.msg}`) }], level: 'debug' },
    { scope: 'boot' },
  )

test('a server out of connection slots makes the store wait for one, not fail', async () =>
  withQueue(async (ref) => {
    // a role allowed two connections: the third a pool of eight opens is refused with 53300, as a server past
    // max_connections refuses every process of an install whose pools add up to more
    const role = ref.schema.replace(/^/, 'r_')
    await sql(ref, `CREATE ROLE ${role} LOGIN PASSWORD 'pw' CONNECTION LIMIT 2`)
    await sql(ref, `GRANT CREATE ON DATABASE ${new URL(ref.url).pathname.slice(1) || 'postgres'} TO ${role}`)
    const url = new URL(ref.url)
    url.username = role
    url.password = 'pw'
    const lines: string[] = []
    const store = await open({ ...ref, url: url.href }, { pool: { max: 8 }, log: logTo(lines) })
    try {
      const items = await Promise.all(
        Array.from({ length: 24 }, (_, i) => store.enqueue(request({ rcpts: [`u${i}@x.example`] }))),
      )
      assert.equal(items.flat().length, 24)
      assert.equal((await store.stats()).items, 24)
      assert.equal(lines.filter((l) => /refused a connection/.test(l)).length, 1)
    } finally {
      await store.close()
      await sql(ref, `DROP SCHEMA ${ref.schema} CASCADE`)
      await sql(ref, `DROP OWNED BY ${role}`)
      await sql(ref, `DROP ROLE ${role}`)
    }
  }))

test('a store refused a connection keeps half the connections it has, so another process gets one', async () =>
  withQueue(async (ref) => {
    // two processes sharing a role allowed two connections
    const role = ref.schema.replace(/^/, 'r_')
    await sql(ref, `CREATE ROLE ${role} LOGIN PASSWORD 'pw' CONNECTION LIMIT 2`)
    await sql(ref, `GRANT CREATE ON DATABASE ${new URL(ref.url).pathname.slice(1) || 'postgres'} TO ${role}`)
    const url = new URL(ref.url)
    url.username = role
    url.password = 'pw'
    // while closed, a new client connects only when the test lets it go: it is still connecting when another is refused
    const gate = { closed: false, waiting: [] as (() => Promise<Error | null>)[] }
    class GatedClient extends pg.Client {
      override connect(): Promise<pg.Client>
      override connect(callback: (err: Error) => void): void
      override connect(callback?: (err: Error) => void): Promise<pg.Client> | undefined {
        if (!callback) return super.connect()
        if (!gate.closed) return void super.connect(callback)
        gate.waiting.push(
          () =>
            new Promise((resolve) =>
              super.connect((err: Error) => {
                callback(err)
                resolve(err)
              }),
            ),
        )
      }
    }
    const connections = async () =>
      (await sql<{ n: number }>(ref, 'SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1', [role]))[0]
        ?.n ?? 0
    const openGate = async () => {
      gate.closed = false
      for (const go of gate.waiting.splice(0)) await go()
    }
    const lines: string[] = []
    // a busy process: no client of its pool is idle long enough to close
    const busy = await open(
      { ...ref, url: url.href },
      { pool: { max: 5, idleTimeoutMillis: 0, Client: GatedClient }, log: logTo(lines) },
    )
    const lock = new pg.Client({ connectionString: ref.url, options: `-c search_path=${ref.schema}` })
    let calls: Promise<unknown>[] = []
    let polling = true
    let poller: Promise<void> | undefined
    try {
      await lock.connect()
      await lock.query('BEGIN')
      await lock.query('LOCK TABLE items')
      // each call holds its connection while it waits for the lock; the pool connects new clients one at a time until
      // the server refuses one, and two more are still connecting then
      gate.closed = true
      calls = Array.from({ length: 5 }, () => busy.stats())
      for (let refused = null; !refused; ) refused = await (await waitFor(() => gate.waiting.shift(), 'a new client'))()
      await waitFor(() => lines.some((l) => /refused a connection/.test(l)), 'the refusal')
      await lock.query('COMMIT')
      await waitFor(async () => (await connections()) < 2, 'the store to give a connection back')
      // the clients still connecting take the slot the store gave back: a pool that counted them in its cap keeps both
      await openGate()
      await Promise.all(calls)
      poller = (async () => {
        while (polling) await busy.stats()
      })()
      const other = await open({ ...ref, url: url.href }, { log: logTo([]) })
      await other.close()
    } finally {
      await lock.end()
      await openGate()
      await Promise.allSettled(calls)
      polling = false
      await poller
      await busy.close()
      await sql(ref, `DROP SCHEMA ${ref.schema} CASCADE`)
      await sql(ref, `DROP OWNED BY ${role}`)
      await sql(ref, `DROP ROLE ${role}`)
    }
  }))

test('a call refused a connection takes the next one the store releases', async () =>
  withQueue(async (ref) => {
    // one connection allowed, and a caller that checks it out again the moment it is back, as the outbound pollers of
    // a busy process do: the refused call must get it between two of those checkouts
    const role = ref.schema.replace(/^/, 'r_')
    await sql(ref, `CREATE ROLE ${role} LOGIN PASSWORD 'pw' CONNECTION LIMIT 1`)
    await sql(ref, `GRANT CREATE ON DATABASE ${new URL(ref.url).pathname.slice(1) || 'postgres'} TO ${role}`)
    const url = new URL(ref.url)
    url.username = role
    url.password = 'pw'
    const store = await open({ ...ref, url: url.href }, { pool: { max: 4 }, log: logTo([]) })
    let polling = true
    const poller = (async () => {
      while (polling) await store.stats()
    })()
    try {
      const started = performance.now()
      assert.equal((await store.enqueue(request({ rcpts: ['a@x.example'] }))).length, 1)
      assert.ok(performance.now() - started < 10_000, 'waited for a slot of another process')
    } finally {
      polling = false
      await poller
      await store.close()
      await sql(ref, `DROP SCHEMA ${ref.schema} CASCADE`)
      await sql(ref, `DROP OWNED BY ${role}`)
      await sql(ref, `DROP ROLE ${role}`)
    }
  }))

test('a call whose transaction committed resolves even when its wake-up after the commit fails', async () =>
  withQueue(async (ref) => {
    const lines: string[] = []
    // the wake-up reads `suspended`, which the writes do not touch: locked, it times out after the commit
    const store = await open(ref, { pool: { statement_timeout: 300 }, log: logTo(lines) })
    const woke: string[] = []
    store.onReady((d) => woke.push(d.domain))
    const locker = new pg.Client({ connectionString: ref.url, options: `-c search_path=${ref.schema}` })
    await locker.connect()
    try {
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE suspended IN ACCESS EXCLUSIVE MODE')
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      assert.ok(await store.get(item?.id as QueueId))
      await locker.query('COMMIT')
      const [lease] = await store.lease(remote('x.example'), 1, 60_000)
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE suspended IN ACCESS EXCLUSIVE MODE')
      await store.release(lease as Lease)
      await locker.query('COMMIT')
      assert.deepEqual(woke, [])
      assert.equal(lines.filter((l) => /^error wake-up failed/.test(l)).length, 2)
      assert.equal((await store.lease(remote('x.example'), 1, 60_000)).length, 1)
    } finally {
      await locker.end()
      await store.close()
    }
  }))

test('destKey: a field beyond the four of today is part of the identity', () => {
  const base = remote('x.example')
  assert.equal(destKey(base), 'remote|x.example|smtp|')
  assert.equal(destKey({ ...base, domain: 'X.Example', relay: { host: 'h', port: 25 } }), 'remote|x.example|smtp|h:25')
  const bounced = { ...base, pool: 'bulk', bounce: 'r' } as Destination
  assert.equal(destKey(bounced), 'remote|x.example|smtp||[["bounce","r"],["pool","bulk"]]')
  assert.equal(destKey({ ...base, pool: undefined } as Destination), destKey(base))
})

test('a destination field beyond the four of today splits queues and is stored with the item', async () =>
  withQueue(async (ref) => {
    const store = await open(ref)
    try {
      const pooled = { ...remote('x.example'), pool: 'bulk' } as Destination
      const items = await store.enqueue(
        request({ rcpts: ['a@x.example', { address: 'b@x.example', destination: pooled }] }),
      )
      assert.equal(items.length, 2)
      assert.equal((await store.ready()).length, 2)
      const [l] = await store.lease(pooled, 10, 60_000)
      assert.deepEqual(l?.item.destination, pooled)
      assert.equal(l?.item.rcpts[0]?.address.address, 'b@x.example')
      assert.equal((await store.lease(remote('x.example'), 10, 60_000)).length, 1)
      assert.deepEqual(await store.lease(remote('never.example'), 10, 60_000), [])
      assert.deepEqual(await store.lease(remote('x.example'), 0, 60_000), [])
    } finally {
      await store.close()
    }
  }))

test('an enqueue whose transaction id is taken gets fresh ids', async () =>
  withQueue(async (ref) => {
    const store = await open(ref)
    try {
      const req = () => ({
        ...request({ rcpts: ['a@x.example'] }),
        origin: { session: null, txn: 'T1' as never, remoteIp: null, auth: null },
      })
      const [first] = await store.enqueue(req())
      const [second] = await store.enqueue(req())
      assert.equal(first?.id, 'T1.1')
      assert.notEqual(second?.id, 'T1.1')
      assert.match(second?.id as string, /^[0-9A-F-]+\.1$/)
    } finally {
      await store.close()
    }
  }))

test('hint(): a hint source wakes the scheduler for work another process queued', async () =>
  withQueue(async (ref) => {
    const store = await open(ref)
    const other = await open(ref)
    try {
      const woke: string[] = []
      store.onReady((d) => woke.push(d.domain))
      // another process enqueues: this one hears nothing until a hint (or its poll)
      const [item] = await other.enqueue(request({ rcpts: ['a@x.example'] }))
      const [y] = await other.enqueue(request({ rcpts: ['b@y.example'] }))
      assert.deepEqual(woke, [])
      const [row] = await sql<{ id: number }>(ref, 'SELECT dest_id AS id FROM items WHERE id = $1', [item?.id])
      const id = (row as { id: number }).id
      await store.hint(Number(id))
      assert.deepEqual(woke, ['x.example'])
      await store.hint(destKey(remote('y.example')))
      assert.deepEqual(woke, ['x.example', 'y.example'])
      await store.hint('*')
      assert.deepEqual(woke.slice(2).sort(), ['x.example', 'y.example'])
      // a wake asked for while one runs runs once more after it
      await Promise.all([store.hint('*'), store.hint('*')])
      woke.length = 4
      await store.hint('remote|nowhere.example|smtp|')
      assert.equal(woke.length, 4)
      // a hint for a destination with nothing to lease announces nothing
      await store.lease(remote('y.example'), 1, 60_000)
      await store.hint(destKey(remote('y.example')))
      assert.equal(woke.length, 4)
      assert.ok(y)
    } finally {
      await other.close()
      await store.close()
    }
  }))

test('a lease call aborted after its claim gives the items back at once', async () =>
  withQueue(async (ref) => {
    const store = await open(ref)
    try {
      await store.enqueue(request({ rcpts: ['a@x.example'] }))
      await assert.rejects(store.lease(remote('x.example'), 5, 3_600_000, abortedAfterClaim()), { name: 'AbortError' })
      assert.equal((await store.lease(remote('x.example'), 5, 60_000)).length, 1)
    } finally {
      await store.close()
    }
  }))

test('list: a cursor the store did not make is a RangeError', async () =>
  withQueue(async (ref) => {
    const store = await open(ref)
    try {
      await assert.rejects(store.list({}, { limit: 10, cursor: 'not-a-cursor' }), RangeError)
    } finally {
      await store.close()
    }
  }))

test('ready() reports a busy destination as having ready items without counting them', async () =>
  withQueue(async (ref) => {
    const store = await open(ref)
    try {
      await store.enqueueMany(Array.from({ length: 3 }, (_, i) => request({ rcpts: [`u${i}@x.example`] })))
      assert.deepEqual(
        (await store.ready()).map((r) => [r.destination.domain, r.count]),
        [['x.example', 1]],
      )
    } finally {
      await store.close()
    }
  }))

test('without any hint, a deferred item another process queued is promoted by the timer and the poll', async () =>
  withQueue(async (ref) => {
    const clock = frozenClock()
    const store = await open(ref, { clock })
    const other = await open(ref, { clock })
    try {
      const woke: string[] = []
      store.onReady((d) => woke.push(d.domain))
      await other.enqueue({ ...request({ rcpts: ['a@x.example'] }), holdUntil: clock.now() + 50 })
      await other.close()
      // the other process is gone before the item is due: this one's poll (ready()) finds and promotes it
      clock.advance(50)
      const ready = await store.ready()
      assert.equal(ready[0]?.count, 1)
      assert.deepEqual(woke, ['x.example'])
      assert.equal((await store.lease(remote('x.example'), 1, 60_000)).length, 1)
    } finally {
      await store.close()
    }
  }))

test('leases of a process on this host that is gone are taken back at open, each ending as one deferred', async () =>
  withQueue(async (ref) => {
    const log = new EventLog()
    const first = await open(ref)
    const items = await first.enqueue(request({ rcpts: ['a@x.example', 'b@y.example', 'c@z.example', 'd@w.example'] }))
    for (const d of ['x', 'y', 'z', 'w']) await first.lease(remote(`${d}.example`), 1, 3_600_000)
    await first.close()
    const [x, y, z] = items as [QueueItem, QueueItem, QueueItem, QueueItem]
    const host = os.hostname()
    // a dead pid, an earlier run of this pid, a live process of another user (EPERM), a process on another host
    await sql(ref, 'UPDATE leases SET holder = $1 WHERE item_id = $2', [`${host}/2147483646@1`, x.id])
    await sql(ref, 'UPDATE leases SET holder = $1 WHERE item_id = $2', [`${host}/${process.pid}@1`, y.id])
    await sql(ref, 'UPDATE leases SET holder = $1 WHERE item_id = $2', [`${host}/1@1`, z.id])
    await sql(ref, `UPDATE leases SET holder = 'elsewhere/2147483646@1' WHERE item_id NOT IN ($1, $2, $3)`, [
      x.id,
      y.id,
      z.id,
    ])
    const again = await open(ref, { onAttemptEnd: log.onAttemptEnd })
    try {
      assert.deepEqual(log.events.map((e) => [e.id, e.end.event, e.end.attempt]).sort(), [
        [x.id, 'deferred', 1],
        [y.id, 'deferred', 1],
      ])
      assert.equal((await again.lease(remote('x.example'), 1, 60_000)).length, 1)
      assert.equal((await again.lease(remote('z.example'), 1, 60_000)).length, 0)
      assert.equal((await again.lease(remote('w.example'), 1, 60_000)).length, 0)
    } finally {
      await again.close()
    }
  }))

test('orphaned bodies are swept once per period, by one process', async () =>
  withQueue(async (ref) => {
    const first = await open(ref)
    const [item] = await first.enqueue(request({ rcpts: ['a@x.example'], body: 'kept' }))
    for (let i = 0; i < 8; i++) await first.enqueue(request({ rcpts: [`r${i}@x.example`], body: `body ${i}` }))
    await first.close()
    const orphan = path.join(ref.dir, 'bodies', 'ab', `ab${'0'.repeat(62)}`)
    await fs.mkdir(path.dirname(orphan), { recursive: true })
    await fs.writeFile(orphan, 'orphan')
    const old = new Date(Date.now() - 2 * 3_600_000)
    await fs.utimes(orphan, old, old)
    // a sweep ran recently: this open does not sweep
    const second = await open(ref)
    await second.close()
    assert.equal(await fs.stat(orphan).then(() => true), true)
    await sql(ref, `UPDATE meta SET value = 0 WHERE key = 'sweep'`)
    const third = await open(ref)
    try {
      await waitFor(async () => !(await fs.stat(orphan).catch(() => null)), 'the sweep')
      assert.equal(await readBody(await third.body((item as QueueItem).id)), 'kept')
      assert.deepEqual(await checkQueuePg(ref), [])
    } finally {
      await third.close()
    }
  }))

test('the items of one enqueueMany end at once; the body goes with the last, never before', async () =>
  withQueue(async (ref) => {
    const a = await open(ref)
    const b = await open(ref)
    try {
      const items = (
        await a.enqueueMany(
          Array.from({ length: 40 }, (_, i) => request({ rcpts: [`u${i}@x.example`], body: `b${i}` })),
        )
      ).flat()
      const body = (await sql<{ body: string }>(ref, 'SELECT DISTINCT body FROM items'))[0]?.body as string
      const leases = [...(await a.lease(remote('x.example'), 40, 60_000))]
      assert.equal(leases.length, 40)
      // two processes end all but one at once; the last still reads its body
      const last = leases.pop() as Lease
      await Promise.all(leases.map((l, i) => (i % 2 ? a : b).complete(l, l.item.rcpts.map(delivered))))
      assert.equal(await readBody(await a.body(last.item.id)), `b${items.findIndex((x) => x.id === last.item.id)}`)
      await b.complete(last, last.item.rcpts.map(delivered))
      assert.deepEqual(await sql(ref, 'SELECT id FROM bodies'), [])
      assert.equal(await fs.stat(path.join(ref.dir, 'bodies', body.slice(0, 2), body)).catch(() => null), null)
    } finally {
      await b.close()
      await a.close()
    }
  }))

test('a body left behind by its last item goes at the next sweep', async () =>
  withQueue(async (ref) => {
    const lines: string[] = []
    // the drop after the commit cannot reach `bodies` while it is locked: it times out, as a crash there would leave it
    const store = await open(ref, { pool: { statement_timeout: 300 }, log: logTo(lines) })
    const locker = new pg.Client({ connectionString: ref.url, options: `-c search_path=${ref.schema}` })
    await locker.connect()
    try {
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      const [l] = await store.lease(remote('x.example'), 1, 60_000)
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE bodies IN ACCESS EXCLUSIVE MODE')
      await store.complete(l as Lease, (item as QueueItem).rcpts.map(delivered))
      await locker.query('COMMIT')
      assert.ok(lines.some((x) => x.startsWith('warn cannot drop unused bodies')))
      assert.equal((await sql(ref, 'SELECT id FROM bodies')).length, 1)
    } finally {
      await locker.end()
      await store.close()
    }
    await sql(ref, `UPDATE meta SET value = 0 WHERE key = 'sweep'`)
    const next = await open(ref)
    try {
      await waitFor(async () => (await sql(ref, 'SELECT id FROM bodies')).length === 0, 'the sweep')
      const files = await fs.readdir(path.join(ref.dir, 'bodies'), { recursive: true })
      assert.deepEqual(
        files.filter((f) => /[0-9a-f]{64}$/.test(f)),
        [],
      )
    } finally {
      await next.close()
    }
  }))

async function scratchBlobs() {
  const { createFsBlobStore } = await import('haraka/blob-fs')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-pg-blobs-'))
  const blobs = await createFsBlobStore({ dir })
  return { blobs, dir }
}

test('a failed sweep and a failed body delete are logged; a missing blob is QUEUE_IO', async () =>
  withQueue(async (ref) => {
    const lines: string[] = []
    const { blobs, dir } = await scratchBlobs()
    const store = await open(ref, {
      blobs: {
        ...blobs,
        name: blobs.name,
        writer: (s) => blobs.writer(s),
        get: (id, range, s) => blobs.get(id, range, s),
        delete: async () => Promise.reject(new Error('read-only')),
        sweep: async () => Promise.reject(new Error('disk gone')),
        close: async () => {
          await blobs.close()
          await fs.rm(dir, { recursive: true, force: true })
        },
      } as typeof blobs,
      log: logTo(lines),
    })
    try {
      await waitFor(() => lines.some((l) => l.includes('body sweep failed')), 'the sweep failure')
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      const [l] = await store.lease(remote('x.example'), 1, 60_000)
      await store.complete(l as never, (item as QueueItem).rcpts.map(delivered))
      assert.ok(lines.some((x) => x.startsWith('warn cannot delete body')))
      const [other] = await store.enqueue(request({ rcpts: ['b@x.example'] }))
      await fs.rm(dir, { recursive: true, force: true })
      await assert.rejects(store.body((other as QueueItem).id), { code: 'QUEUE_IO' })
    } finally {
      await store.close()
    }
  }))

test('listeners that throw are logged, not raised', async () =>
  withQueue(async (ref) => {
    const lines: string[] = []
    const store = await open(ref, {
      log: logTo(lines),
      onAttemptEnd: () => {
        throw new Error('listener bug')
      },
    })
    try {
      store.onReady(() => {
        throw new Error('ready bug')
      })
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      const [l] = await store.lease(remote('x.example'), 1, 60_000)
      await store.complete(l as never, (item as QueueItem).rcpts.map(delivered))
      assert.ok(lines.some((x) => x.includes('onReady listener failed')))
      assert.ok(lines.some((x) => x.includes('onAttemptEnd listener failed')))
    } finally {
      await store.close()
    }
  }))

test('a serialization failure runs the transaction again; another failure is QUEUE_IO and leaves no body', async () =>
  withQueue(async (ref) => {
    const store = await open(ref)
    try {
      await sql(
        ref,
        `CREATE SEQUENCE fail_once;
         CREATE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
           IF nextval('fail_once') = 1 THEN RAISE EXCEPTION 'conflict' USING ERRCODE = '40001'; END IF;
           IF NEW.refs = 7 THEN RAISE EXCEPTION 'refused' USING ERRCODE = '23514'; END IF;
           RETURN NEW; END $$;
         CREATE TRIGGER fail_once BEFORE INSERT ON bodies FOR EACH ROW EXECUTE FUNCTION fail_once()`,
      )
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      assert.equal((await store.get((item as QueueItem).id))?.id, (item as QueueItem).id)
      const seven = Array.from({ length: 7 }, (_, i) => `r@d${i}.example`)
      await assert.rejects(store.enqueue(request({ rcpts: seven })), { code: 'QUEUE_IO' })
      assert.equal((await store.stats()).items, 1)
      assert.deepEqual(await checkQueuePg(ref), [])
      const files = await fs.readdir(path.join(ref.dir, 'bodies'), { recursive: true })
      assert.equal(files.filter((f) => /[0-9a-f]{64}$/.test(f)).length, 1)
    } finally {
      await store.close()
    }
  }))

test('a failed wake is logged and retried', async () =>
  withQueue(async (ref) => {
    const lines: string[] = []
    const clock = frozenClock()
    const store = await open(ref, { log: logTo(lines), clock })
    try {
      await sql(
        ref,
        `CREATE FUNCTION no_promote() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
           RAISE EXCEPTION 'no' USING ERRCODE = '23514'; END $$;
         CREATE TRIGGER no_promote BEFORE UPDATE ON items FOR EACH ROW EXECUTE FUNCTION no_promote()`,
      )
      await store.enqueue({ ...request({ rcpts: ['a@x.example'] }), holdUntil: clock.now() + 30 })
      clock.advance(30)
      await waitFor(
        () => lines.filter((l) => l.includes('queue wake failed')).length >= 2,
        'the failed wake and its retry',
      )
      await assert.rejects(store.stats(), { code: 'QUEUE_IO' })
    } finally {
      await store.close()
    }
  }))

test('open: a newer schema is refused, a bad URL is QUEUE_IO, bodies need a place, the schema name is checked', async () =>
  withQueue(async (ref) => {
    const store = await open(ref)
    await store.close()
    await store.close()
    await assert.rejects(store.stats(), /closed/)
    await sql(ref, 'UPDATE schema_version SET version = $1', [SCHEMA_VERSION + 1])
    await assert.rejects(createPostgresQueueStore({ url: ref.url, schema: ref.schema, dir: ref.dir }).opened, {
      code: 'QUEUE_CORRUPT',
    })
    const nodir = createPostgresQueueStore({ url: ref.url, schema: `${ref.schema}_b` })
    await assert.rejects(nodir.opened, /needs `dir` or `blobs`/)
    await nodir.close()
    await sql(ref, `DROP SCHEMA ${ref.schema}_b CASCADE`)
    const bad = createPostgresQueueStore({ url: 'postgres://nobody@127.0.0.1:1/none', dir: ref.dir })
    await assert.rejects(bad.opened, { code: 'QUEUE_IO' })
    await assert.rejects(bad.get('x' as QueueId), { code: 'QUEUE_IO' })
    await bad.close()
    assert.throws(() => createPostgresQueueStore({ url: ref.url, schema: 'Bad-Name', dir: ref.dir }), /schema name/)
    assert.throws(() => createPostgresQueueStore({ url: ref.url, schema: ref.schema, dir: ref.dir, shared: true }), {
      message: /bodies every host can read: S3 .*\[bodies\] store = s3.* every host mounts.*\[bodies\] shared = true/,
    })
  }))

test('a version 1 schema is migrated: its items stay queued, and new ones carry their campaign and pool', async () =>
  withQueue(async (ref) => {
    await sql(ref, `CREATE SCHEMA ${ref.schema}`)
    await sql(ref, MIGRATIONS[0] as string)
    await sql(ref, 'CREATE TABLE schema_version (version integer NOT NULL); INSERT INTO schema_version VALUES (1)')
    const data = JSON.stringify({
      mailFrom: { address: '', user: null, host: null, original: '' },
      rcpts: [],
      notes: {},
    })
    await sql(
      ref,
      `INSERT INTO dests (key, class, domain, data) VALUES ('remote|x.example|smtp|', 'remote', 'x.example', $1)`,
      [JSON.stringify(remote('x.example'))],
    )
    await sql(ref, `INSERT INTO bodies (id, refs) VALUES ('b', 1)`)
    await sql(
      ref,
      `INSERT INTO items (id, dest_id, state, next_at, priority, queued_at, attempts, size, body, data)
       SELECT 'old.1', id, 0, 0, 0, 0, 0, 0, 'b', $1 FROM dests`,
      [data],
    )
    const store = await open(ref)
    try {
      assert.deepEqual(await sql(ref, 'SELECT version FROM schema_version'), [{ version: SCHEMA_VERSION }])
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'], campaign: 'promo', pool: 'bulk' }))
      assert.deepEqual(
        (await store.list({ campaign: 'promo', pool: 'bulk' }, { limit: 10 })).items.map((i) => i.id),
        [(item as QueueItem).id],
      )
      assert.deepEqual(
        (await store.lease(remote('x.example'), 10, 60_000)).map((l) => l.item.id),
        ['old.1'],
      )
    } finally {
      await store.close()
    }
  }))

test('stores opening a new schema together migrate it once; a store closed while opening stays closed', async () =>
  withQueue(async (ref) => {
    const stores = Array.from({ length: 4 }, () =>
      createPostgresQueueStore({ url: ref.url, schema: ref.schema, dir: ref.dir }),
    )
    await Promise.all(stores.map((s) => s.opened))
    assert.deepEqual(await sql(ref, 'SELECT version FROM schema_version'), [{ version: SCHEMA_VERSION }])
    await Promise.all(stores.map((s) => s.close()))
    const early = createPostgresQueueStore({ url: ref.url, schema: ref.schema, dir: ref.dir, fsync: false })
    await early.close()
    await assert.rejects(early.lease(remote('x.example'), 1, 1000), /closed/)
  }))
