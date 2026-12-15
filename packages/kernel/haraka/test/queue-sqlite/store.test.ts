import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { type Cancellable, createLogger, type QueueId, textSink } from '#core'
import type { Destination, Lease, QueueItem } from '#queue'
import { waitFor } from '@haraka/testing'
import {
  delivered,
  EventLog,
  readBody,
  remote,
  request,
  testClock,
} from '../../../../../conformance/server/queue/kit.ts'
import {
  createSqliteQueueStore,
  destKey,
  MIGRATIONS,
  SCHEMA_VERSION,
  type SqliteQueueStoreOptions,
} from '../../src/queue-sqlite/index.ts'
import { checkQueueDb } from './fixtures/check.ts'

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-sqlite-'))
  try {
    await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function open(opts: SqliteQueueStoreOptions) {
  const store = createSqliteQueueStore(opts)
  await store.opened
  return store
}

function sql(dir: string, statement: string, ...params: (string | number | null)[]): void {
  const db = new DatabaseSync(path.join(dir, 'queue.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.prepare(statement).run(...params)
  } finally {
    db.close()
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

test('destKey: a field beyond the four of today is part of the identity', () => {
  const base = remote('x.example')
  assert.equal(destKey(base), 'remote|x.example|smtp|')
  assert.equal(destKey({ ...base, domain: 'X.Example', relay: { host: 'h', port: 25 } }), 'remote|x.example|smtp|h:25')
  const bounced = { ...base, pool: 'bulk', bounce: 'r' } as Destination
  assert.equal(destKey(bounced), 'remote|x.example|smtp||[["bounce","r"],["pool","bulk"]]')
  assert.equal(destKey({ ...base, pool: undefined } as Destination), destKey(base))
})

test('a destination field beyond the four of today splits queues and is stored with the item', async () =>
  withDir(async (dir) => {
    const store = await open({ dir })
    try {
      const pooled = { ...remote('x.example'), pool: 'bulk' } as Destination
      const items = await store.enqueue(
        request({ rcpts: ['a@x.example', { address: 'b@x.example', destination: pooled }] }),
      )
      assert.equal(items.length, 2)
      const ready = await store.ready()
      assert.equal(ready.length, 2)
      const [l] = await store.lease(pooled, 10, 60_000)
      assert.deepEqual(l?.item.destination, pooled)
      assert.equal(l?.item.rcpts[0]?.address.address, 'b@x.example')
      assert.deepEqual((await store.get(l?.item.id as QueueId))?.destination, pooled)
      assert.equal((await store.lease(remote('x.example'), 10, 60_000)).length, 1)
    } finally {
      await store.close()
    }
  }))

test('leases of a process that is gone are taken back at open, each ending as one deferred', async () =>
  withDir(async (dir) => {
    const log = new EventLog()
    const first = await open({ dir })
    const items = await first.enqueue(request({ rcpts: ['a@x.example', 'b@y.example', 'c@z.example'] }))
    await first.lease(remote('x.example'), 1, 3_600_000)
    await first.lease(remote('y.example'), 1, 3_600_000)
    await first.lease(remote('z.example'), 1, 3_600_000)
    await first.close()
    const [x, y] = items as [QueueItem, QueueItem, QueueItem]
    // a dead pid, and an earlier run of this pid; the third lease's holder is this process and stays
    sql(dir, 'UPDATE items SET lease_holder = ? WHERE id = ?', `${os.hostname()}/2147483646@1`, x.id)
    sql(dir, 'UPDATE items SET lease_holder = ? WHERE id = ?', `${os.hostname()}/${process.pid}@1`, y.id)
    const again = await open({ dir, onAttemptEnd: log.onAttemptEnd })
    try {
      assert.deepEqual(log.events.map((e) => [e.id, e.end.event, e.end.attempt]).sort(), [
        [x.id, 'deferred', 1],
        [y.id, 'deferred', 1],
      ])
      assert.equal((await again.lease(remote('x.example'), 1, 60_000)).length, 1)
      assert.equal((await again.lease(remote('z.example'), 1, 60_000)).length, 0)
    } finally {
      await again.close()
    }
  }))

test('a lease call aborted after its claim gives the items back at once', async () =>
  withDir(async (dir) => {
    const store = await open({ dir })
    try {
      await store.enqueue(request({ rcpts: ['a@x.example'] }))
      await assert.rejects(store.lease(remote('x.example'), 5, 3_600_000, abortedAfterClaim()), { name: 'AbortError' })
      assert.equal((await store.lease(remote('x.example'), 5, 60_000)).length, 1)
    } finally {
      await store.close()
    }
  }))

test('list: a cursor the store did not make is a RangeError', async () =>
  withDir(async (dir) => {
    const store = await open({ dir })
    try {
      await assert.rejects(store.list({}, { limit: 10, cursor: 'not-a-cursor' }), RangeError)
    } finally {
      await store.close()
    }
  }))

test('a holder this process cannot signal (EPERM) is alive', async () =>
  withDir(async (dir) => {
    const first = await open({ dir })
    const [item] = await first.enqueue(request({ rcpts: ['a@x.example'] }))
    await first.lease(remote('x.example'), 1, 3_600_000)
    await first.close()
    // pid 1 exists and belongs to another user
    sql(dir, 'UPDATE items SET lease_holder = ? WHERE id = ?', `${os.hostname()}/1@1`, (item as QueueItem).id)
    const again = await open({ dir })
    try {
      assert.equal((await again.list({ state: 'leased' }, { limit: 10 })).items.length, 1)
    } finally {
      await again.close()
    }
  }))

test('leases of another host, or of a holder that names none, are left to expire', async () =>
  withDir(async (dir) => {
    const first = await open({ dir })
    const items = await first.enqueue(request({ rcpts: ['a@x.example', 'b@y.example'] }))
    await first.lease(remote('x.example'), 1, 3_600_000)
    await first.lease(remote('y.example'), 1, 3_600_000)
    await first.close()
    const [x, y] = items as [QueueItem, QueueItem]
    // containers that share the file each see the other's pids as gone, or as their own pid 1
    sql(dir, 'UPDATE items SET lease_holder = ? WHERE id = ?', 'elsewhere/2147483646@1', x.id)
    sql(dir, 'UPDATE items SET lease_holder = ? WHERE id = ?', `${process.pid}@1`, y.id)
    const again = await open({ dir })
    try {
      assert.equal((await again.list({ state: 'leased' }, { limit: 10 })).items.length, 2)
    } finally {
      await again.close()
    }
  }))

test('orphaned bodies are swept once per period, by one process', async () =>
  withDir(async (dir) => {
    const first = await open({ dir })
    const [item] = await first.enqueue(request({ rcpts: ['a@x.example'], body: 'kept' }))
    await first.close()
    const orphan = path.join(dir, 'bodies', 'ab', `ab${'0'.repeat(62)}`)
    await fs.mkdir(path.dirname(orphan), { recursive: true })
    await fs.writeFile(orphan, 'orphan')
    const old = new Date(Date.now() - 2 * 3_600_000)
    await fs.utimes(orphan, old, old)
    // a sweep ran recently: this open does not sweep
    const second = await open({ dir })
    await second.close()
    assert.equal(await fs.stat(orphan).then(() => true), true)
    sql(dir, `UPDATE meta SET value = 0 WHERE key = 'sweep'`)
    const third = await open({ dir })
    try {
      await waitFor(async () => !(await fs.stat(orphan).catch(() => null)), 'the sweep')
      assert.equal(await readBody(await third.body((item as QueueItem).id)), 'kept')
    } finally {
      await third.close()
    }
  }))

test('a failed sweep is logged', async () =>
  withDir(async (dir) => {
    const lines: string[] = []
    const store = await open({
      dir,
      blobs: { ...(await failingBlobs()), sweep: async () => Promise.reject(new Error('disk gone')) } as never,
      log: logTo(lines),
    })
    await waitFor(() => lines.some((l) => l.includes('body sweep failed')), 'the sweep failure')
    await store.close()
  }))

async function failingBlobs() {
  const { createFsBlobStore } = await import('#blob-fs')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-sqlite-blobs-'))
  const blobs = await createFsBlobStore({ dir })
  return { ...blobs, close: async () => fs.rm(dir, { recursive: true, force: true }) }
}

const logTo = (lines: string[]) =>
  createLogger(
    { sinks: [{ format: 'json', write: (r) => void lines.push(`${r.level} ${r.msg}`) }], level: 'debug' },
    { scope: 'boot' },
  )

/** The body blobs under `dir`/bodies, by blob-fs's `<ab>/<sha256>` layout. */
async function blobFiles(dir: string): Promise<string[]> {
  const root = path.join(dir, 'bodies')
  const shards = (await fs.readdir(root)).filter((s) => /^[0-9a-f]{2}$/.test(s))
  return (await Promise.all(shards.map((s) => fs.readdir(path.join(root, s))))).flat()
}

test('enqueueMany writes one body blob for the batch, removed with its last item', async () =>
  withDir(async (dir) => {
    const store = await open({ dir })
    try {
      const batch = await store.enqueueMany(
        Array.from({ length: 5 }, (_, i) =>
          request({ rcpts: [`r${i}@x.example`], body: `X: ${i}\r\n\r\nbody ${i}\r\n` }),
        ),
      )
      assert.equal((await blobFiles(dir)).length, 1)
      const leases = await store.lease(remote('x.example'), 10, 60_000)
      assert.equal(leases.length, 5)
      for (const [k, l] of leases.entries()) {
        const i = batch.findIndex((items) => items[0]?.id === l.item.id)
        assert.equal(await readBody(await store.body(l.item.id)), `X: ${i}\r\n\r\nbody ${i}\r\n`)
        await store.complete(l, l.item.rcpts.map(delivered))
        assert.equal((await blobFiles(dir)).length, k === 4 ? 0 : 1)
      }
    } finally {
      await store.close()
    }
  }))

test("lease() takes back another process's expired lease within a second of its expiry", async () =>
  withDir(async (dir) => {
    const clock = testClock()
    const log = new EventLog()
    const store = await open({ dir, clock, onAttemptEnd: log.onAttemptEnd })
    const peer = await open({ dir, clock })
    try {
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      await peer.lease(remote('x.example'), 1, 60_000)
      clock.advance(59_500)
      assert.deepEqual(await store.lease(remote('y.example'), 1, 60_000), [])
      clock.advance(501)
      assert.deepEqual(await store.lease(remote('x.example'), 1, 60_000), [], 'looked less than a second ago')
      clock.advance(500)
      const [again] = await store.lease(remote('x.example'), 1, 60_000)
      assert.equal(again?.item.attempts, 1)
      assert.deepEqual(
        log.of((item as QueueItem).id).map((e) => [e.event, e.attempt]),
        [['deferred', 1]],
      )
    } finally {
      await peer.close()
      await store.close()
    }
  }))

test('tells the other processes when a destination has ready items again after none, and wakes on their hint', async () =>
  withDir(async (dir) => {
    const clock = testClock()
    const peer = await open({ dir, clock })
    const notified: number[] = []
    const store = await open({
      dir,
      clock,
      notify: (id) => {
        notified.push(id)
        void peer.hint(id)
      },
    })
    const woke: string[] = []
    const stop = peer.onReady((d) => woke.push(d.domain))
    try {
      await store.enqueue(request({ rcpts: ['a@x.example'] }))
      await waitFor(() => woke.length === 1, 'the peer is told of the new mail')
      await store.enqueue(request({ rcpts: ['b@x.example'] }))
      assert.equal(notified.length, 1, 'x.example had ready items already')
      const [first, second] = await peer.lease(remote('x.example'), 10, 60_000)
      await peer.complete(first as Lease, (first as Lease).item.rcpts.map(delivered))
      await peer.defer(second as Lease, clock.now() + 1000, (second as Lease).item.rcpts)
      clock.advance(1000)
      await store.ready()
      await waitFor(() => woke.length === 2, 'the peer is told of the retry')
      assert.deepEqual(woke, ['x.example', 'x.example'])
      assert.equal(notified.length, 2)
    } finally {
      stop()
      await store.close()
      await peer.close()
    }
  }))

test('a newer schema is refused', async () =>
  withDir(async (dir) => {
    const db = new DatabaseSync(path.join(dir, 'queue.sqlite'))
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    db.close()
    const store = createSqliteQueueStore({ dir })
    await assert.rejects(store.opened, { code: 'QUEUE_CORRUPT' })
    await assert.rejects(store.stats(), { code: 'QUEUE_CORRUPT' })
    await store.close()
  }))

test('a version 1 file is migrated: its items stay queued, and new ones carry their campaign and pool', async () =>
  withDir(async (dir) => {
    const db = new DatabaseSync(path.join(dir, 'queue.sqlite'))
    db.exec(MIGRATIONS[0] as string)
    db.exec('PRAGMA user_version = 1')
    const data = JSON.stringify({
      mailFrom: { address: '', user: null, host: null, original: '' },
      rcpts: [],
      notes: {},
    })
    db.prepare(
      `INSERT INTO dests (key, class, domain, data) VALUES ('remote|x.example|smtp|', 'remote', 'x.example', ?)`,
    ).run(JSON.stringify(remote('x.example')))
    db.prepare(`INSERT INTO items (id, dest_id, state, next_at, priority, queued_at, attempts, size, body, data)
      SELECT 'old.1', id, 0, 0, 0, 0, 0, 0, 'b', ? FROM dests`).run(data)
    db.close()
    const store = await open({ dir })
    try {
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

test('a failed migration is rolled back', async () =>
  withDir(async (dir) => {
    const db = new DatabaseSync(path.join(dir, 'queue.sqlite'))
    db.exec('CREATE TABLE dests (x)')
    db.close()
    const store = createSqliteQueueStore({ dir })
    await assert.rejects(store.opened, { code: 'QUEUE_IO' })
    await store.close()
  }))

test('body(): a missing blob is an I/O error; an ended item is not found', async () =>
  withDir(async (dir) => {
    const store = await open({ dir })
    try {
      const [a] = await store.enqueue(request({ rcpts: ['a@x.example'], body: '' }))
      assert.equal(await readBody(await store.body((a as QueueItem).id)), '')
      const [b] = await store.enqueue(request({ rcpts: ['b@x.example'] }))
      sql(dir, 'UPDATE bodies SET id = id WHERE 0')
      const blob = path.join(dir, 'bodies')
      for (const shard of await fs.readdir(blob)) {
        if (shard === 'tmp') continue
        for (const f of await fs.readdir(path.join(blob, shard))) await fs.rm(path.join(blob, shard, f))
      }
      await assert.rejects(store.body((b as QueueItem).id), { code: 'QUEUE_IO' })
      await assert.rejects(store.body('nope' as QueueId), { code: 'QUEUE_NOT_FOUND' })
    } finally {
      await store.close()
    }
  }))

test('body(): an item that ends between the read and the open is not found', async () =>
  withDir(async (dir) => {
    const fsBlobs = await failingBlobs()
    let gone: (() => Promise<void>) | undefined
    const blobs = {
      ...fsBlobs,
      get: async (...args: Parameters<typeof fsBlobs.get>) => {
        await gone?.()
        return fsBlobs.get(...args)
      },
    }
    const store = await open({ dir, blobs: blobs as never })
    try {
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      const [l] = await store.lease(remote('x.example'), 1, 60_000)
      gone = () => store.complete(l as never, (item as QueueItem).rcpts.map(delivered))
      await assert.rejects(store.body((item as QueueItem).id), { code: 'QUEUE_NOT_FOUND' })
    } finally {
      await store.close()
    }
  }))

test('the trigger-kept counters match the items after a mixed workload', async () =>
  withDir(async (dir) => {
    const clock = testClock()
    const store = await open({ dir, clock })
    try {
      for (let i = 0; i < 30; i++)
        await store.enqueue(request({ rcpts: [`r${i}@d${i % 3}.example`, `s${i}@e.example`] }))
      for (const d of ['d0.example', 'd1.example', 'e.example']) {
        for (const l of await store.lease(remote(d), 5, 60_000)) {
          const r = l.item.rcpts
          if (d === 'd0.example') await store.complete(l, r.map(delivered))
          else if (d === 'd1.example') await store.defer(l, clock.now() + 1000, [])
          else await store.release(l)
        }
      }
      const listed = await store.list({ domain: 'd2.example' }, { limit: 2 })
      await store.quarantine(listed.items[0]?.id as QueueId, 'test')
      await store.remove(listed.items[1]?.id as QueueId)
      clock.advance(1001)
      await store.ready()
      assert.deepEqual(await checkQueueDb(dir), [])
      const stats = await store.stats()
      assert.equal(stats.items, 54)
      assert.deepEqual(stats.byClassState.map((r) => [r.state, r.count]).sort(), [
        ['quarantined', 1],
        ['ready', 53],
      ])
      // the same item counted per state through the list filters
      assert.equal((await store.list({ state: 'ready' }, { limit: 100 })).items.length, 53)
    } finally {
      await store.close()
    }
  }))

test('promotion and expiry of a backlog larger than one batch continue on the next tick', async () =>
  withDir(async (dir) => {
    const clock = testClock()
    const log = new EventLog()
    const store = await open({ dir, clock, fsync: false, onAttemptEnd: log.onAttemptEnd })
    try {
      const n = 5002
      const rcpts = Array.from({ length: n }, (_, i) => `r@d${i}.example`)
      await store.enqueue({ ...request({ rcpts }), holdUntil: clock.now() + 1000 })
      clock.advance(1001)
      const first = await store.ready()
      assert.equal(first.filter((r) => r.count > 0).length, 5000)
      await waitFor(async () => (await store.stats()).byClassState[0]?.count === n, 'the rest promoted')
      for (let i = 0; i < n; i++) await store.lease(remote(`d${i}.example`), 1, 1)
      clock.advance(2)
      await waitFor(() => log.events.length === n, 'every expiry')
      assert.deepEqual(await checkQueueDb(dir), [])
    } finally {
      await store.close()
    }
  }))

test('listeners and onAttemptEnd that throw are logged; a suspended destination is not announced', async () =>
  withDir(async (dir) => {
    const lines: string[] = []
    const store = await open({
      dir,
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
      const woke: string[] = []
      store.onReady((d) => woke.push(d.domain))
      await store.suspend({ class: 'remote', domain: 'y.example' }, null)
      await store.enqueue(request({ rcpts: ['b@y.example'] }))
      assert.deepEqual(woke, [])
      assert.deepEqual(await store.lease(remote('nowhere.example'), 1, 60_000), [])
      assert.deepEqual(await store.lease(remote('y.example'), 0, 60_000), [])
    } finally {
      await store.close()
    }
  }))

test('an enqueue whose commit fails removes its body; calls after close fail', async () =>
  withDir(async (dir) => {
    const store = await open({ dir })
    // a trigger that refuses items stands in for a full disk at commit
    sql(dir, `CREATE TRIGGER refuse BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
    await assert.rejects(store.enqueue(request({ rcpts: ['a@x.example'] })), { code: 'QUEUE_IO' })
    const shards = (await fs.readdir(path.join(dir, 'bodies'))).filter((s) => s !== 'tmp')
    for (const s of shards) assert.deepEqual(await fs.readdir(path.join(dir, 'bodies', s)), [])
    const ac = new AbortController()
    let pulls = 0
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (++pulls === 2) ac.abort(new Error('client gone'))
        c.enqueue(new Uint8Array(10))
      },
    })
    await assert.rejects(store.enqueue({ ...request({ rcpts: ['a@x.example'] }), body }, ac.signal), /client gone/)
    await store.close()
    await store.close()
    await assert.rejects(store.stats(), { code: 'QUEUE_IO' })
  }))

test('a body stream that fails, and a body delete that fails, are reported', async () =>
  withDir(async (dir) => {
    const lines: string[] = []
    const fsBlobs = await failingBlobs()
    const blobs = { ...fsBlobs, delete: async () => Promise.reject(new Error('read-only')) }
    const store = await open({ dir, blobs: blobs as never, log: logTo(lines) })
    try {
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          c.error(new Error('socket reset'))
        },
      })
      await assert.rejects(store.enqueue({ ...request({ rcpts: ['a@x.example'] }), body }), {
        code: 'QUEUE_IO',
        message: /socket reset/,
      })
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      assert.equal(await store.remove((item as QueueItem).id), true)
      assert.ok(lines.some((l) => l.includes('cannot delete body')))
    } finally {
      await store.close()
    }
  }))

test('a file broken under the store fails calls with QUEUE_IO, and the timer retries', async () =>
  withDir(async (dir) => {
    const lines: string[] = []
    const clock = testClock()
    const store = await open({ dir, clock, log: logTo(lines) })
    try {
      sql(dir, 'ALTER TABLE suspended RENAME TO gone')
      // the enqueue of a held item does not read the suspensions; its wake does
      // far enough ahead that a slow enqueue (fsync under load) still finds it in the future
      await store.enqueue({ ...request({ rcpts: ['a@x.example'] }), holdUntil: clock.now() + 1500 })
      await assert.rejects(
        store.get('x' as QueueId).then(() => store.lease(remote('x.example'), 1, 1000)),
        {
          code: 'QUEUE_IO',
        },
      )
      await waitFor(() => lines.some((l) => l.includes('queue wake failed')), 'the failed wake')
      sql(dir, 'ALTER TABLE gone RENAME TO suspended')
      sql(dir, 'ALTER TABLE items RENAME TO gone')
      await assert.rejects(store.get('x' as QueueId), { code: 'QUEUE_IO' })
      sql(dir, 'ALTER TABLE gone RENAME TO items')
    } finally {
      await store.close()
    }
  }))

test('the WAL is checkpointed after a WAL fsync once enough commits piled up', async () =>
  withDir(async (dir) => {
    const store = await open({ dir })
    const walSize = async () => (await fs.stat(path.join(dir, 'queue.sqlite-wal'))).size
    try {
      const domains = Array.from({ length: 210 }, (_, i) => `r@d${i}.example`)
      const items = await store.enqueue(request({ rcpts: domains }))
      const leases = []
      for (const item of items) leases.push(...(await store.lease(item.destination, 1, 60_000)))
      const grown = await walSize()
      // this outcome's fsync checkpoints; later commits then reuse the WAL from its start instead of growing it
      await store.quarantine((items[0] as QueueItem).id, 'test')
      for (const l of leases.slice(1)) await store.release(l)
      assert.ok((await walSize()) < grown * 1.5, `WAL grew from ${grown} to ${await walSize()}`)
    } finally {
      await store.close()
    }
  }))

test('list by domain covers every destination of the domain, in age order; list by tenant', async () =>
  withDir(async (dir) => {
    const clock = testClock()
    const store = await open({ dir, clock })
    try {
      const relayed = { ...remote('x.example'), relay: { host: 'smarthost', port: 587 } }
      const [a] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      clock.advance(5)
      const [b] = await store.enqueue(request({ rcpts: [{ address: 'b@x.example', destination: relayed }] }))
      clock.advance(5)
      const [c] = await store.enqueue({ ...request({ rcpts: ['c@x.example'] }), tenant: 't1' as never })
      await store.enqueue(request({ rcpts: ['d@y.example'] }))
      const ids = (items: readonly QueueItem[]) => items.map((i) => i.id)
      const page = await store.list({ domain: 'X.example' }, { limit: 2 })
      assert.deepEqual(ids(page.items), [a?.id, b?.id])
      assert.deepEqual(
        ids((await store.list({ domain: 'x.example' }, { limit: 2, cursor: page.cursor as string })).items),
        [c?.id],
      )
      assert.deepEqual(ids((await store.list({ tenant: 't1' as never }, { limit: 10 })).items), [c?.id])
      assert.deepEqual((await store.list({ domain: 'none.example' }, { limit: 10 })).items, [])
    } finally {
      await store.close()
    }
  }))

test('after one lease expires, the timer is armed for the next one even with nothing waiting', async () =>
  withDir(async (dir) => {
    const log = new EventLog()
    const store = await open({ dir, onAttemptEnd: log.onAttemptEnd })
    try {
      const woke: string[] = []
      store.onReady((d) => woke.push(d.domain))
      await store.enqueue(request({ rcpts: ['a@x.example', 'b@y.example'] }))
      woke.length = 0
      await store.lease(remote('x.example'), 1, 30)
      await store.lease(remote('y.example'), 1, 150)
      await waitFor(() => woke.length === 2, 'both expiries', { timeoutMs: 3000 })
      assert.deepEqual(woke, ['x.example', 'y.example'])
    } finally {
      await store.close()
    }
  }))

/** Holds the file's write lock from another connection until the returned function is called. */
function holdWriteLock(dir: string): () => void {
  const db = new DatabaseSync(path.join(dir, 'queue.sqlite'))
  db.exec('BEGIN IMMEDIATE')
  return () => {
    db.exec('COMMIT')
    db.close()
  }
}

test("a write waits for another process's write lock with the event loop running; a write that fails undoes only itself", async () =>
  withDir(async (dir) => {
    const store = await open({ dir })
    try {
      const release = holdWriteLock(dir)
      let ticks = 0
      const timer = setInterval(() => ticks++, 5)
      const writes = Promise.allSettled([
        store.enqueue(request({ rcpts: ['a@x.example'] })),
        store.quarantine('nope' as QueueId, 'test'),
        store.enqueue(request({ rcpts: ['b@x.example'] })),
      ])
      await new Promise((r) => setTimeout(r, 200))
      clearInterval(timer)
      release()
      assert.ok(ticks >= 10, `the event loop ran ${ticks} ticks in 200 ms`)
      const [a, missing, b] = await writes
      assert.equal(a.status, 'fulfilled')
      assert.equal(b.status, 'fulfilled')
      assert.equal((missing as PromiseRejectedResult).reason.code, 'QUEUE_NOT_FOUND')
      assert.equal((await store.stats()).items, 2)
    } finally {
      await store.close()
    }
  }))

test('a write rolled back whole takes the writes of its round with it; a failed commit fails its round', async () =>
  withDir(async (dir) => {
    const fsBlobs = await failingBlobs()
    let stored = 0
    const blobs = {
      ...fsBlobs,
      writer: (signal?: Cancellable) => {
        const w = fsBlobs.writer(signal)
        return { ...w, commit: async (s?: Cancellable) => w.commit(s).finally(() => stored++) }
      },
    }
    const store = await open({ dir, blobs: blobs as never })
    try {
      sql(
        dir,
        `CREATE TRIGGER doomed BEFORE INSERT ON items WHEN NEW.tenant = 'doomed' BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END`,
      )
      let release = holdWriteLock(dir)
      const round = Promise.allSettled([
        store.enqueue(request({ rcpts: ['a@x.example'] })),
        store.enqueue(request({ rcpts: ['b@x.example'], tenant: 'doomed' })),
      ])
      // an enqueue joins the waiting round once its body is stored, which takes each its own time
      await waitFor(() => stored === 2, 'both bodies stored')
      release()
      for (const r of await round) assert.match((r as PromiseRejectedResult).reason.message, /disk full/)
      sql(dir, 'DROP TRIGGER doomed')
      // a deferred foreign key is checked at COMMIT
      sql(dir, 'CREATE TABLE parent (id INTEGER PRIMARY KEY)')
      sql(dir, 'CREATE TABLE child (pid INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)')
      sql(dir, 'CREATE TRIGGER orphan AFTER INSERT ON items BEGIN INSERT INTO child VALUES (1); END')
      release = holdWriteLock(dir)
      const refused = Promise.allSettled([store.enqueue(request({ rcpts: ['c@x.example'] }))])
      await new Promise((r) => setTimeout(r, 50))
      release()
      assert.match(((await refused)[0] as PromiseRejectedResult).reason.message, /FOREIGN KEY/)
      sql(dir, 'DROP TRIGGER orphan')
      await store.enqueue(request({ rcpts: ['d@x.example'] }))
      assert.equal((await store.stats()).items, 1)
    } finally {
      await store.close()
    }
  }))

test('a write round that fails at open takes the body sweep claim with it, logged and not left unhandled', async () =>
  withDir(async (dir) => {
    await (await open({ dir })).close()
    const clock = testClock()
    const lines: string[] = []
    const log = createLogger({ sinks: [textSink((l) => void lines.push(l))] }, { scope: 'boot' })
    const release = holdWriteLock(dir)
    const store = createSqliteQueueStore({ dir, clock, log })
    try {
      await new Promise((r) => setTimeout(r, 50))
      // the first round (the sweep claim, the first wake) waits for the lock past its limit and fails whole
      clock.advance(30_001)
      await store.opened
      await waitFor(() => lines.some((l) => /body sweep skipped/.test(l)), 'the failed claim is logged')
    } finally {
      release()
      await store.close()
    }
  }))

test('a write gives up on a write lock held for 30 s', async () =>
  withDir(async (dir) => {
    const clock = testClock()
    const store = await open({ dir, clock })
    const release = holdWriteLock(dir)
    try {
      const write = store.enqueue(request({ rcpts: ['a@x.example'] }))
      await new Promise((r) => setTimeout(r, 50))
      clock.advance(30_001)
      await assert.rejects(write, { code: 'QUEUE_IO', message: /database is locked/ })
    } finally {
      release()
      await store.close()
    }
  }))

test('the WAL stays bounded while several processes fill the queue', async () =>
  withDir(async (dir) => {
    // made once, so the fillers do not race for the schema
    await (await open({ dir })).close()
    const fill = path.join(import.meta.dirname, 'fixtures', 'fill.ts')
    const fillers = Array.from({ length: 4 }, (_, i) =>
      promisify(execFile)(process.execPath, [fill, dir, String(i * 5000), '5000']),
    )
    let peak = 0
    let done = false
    const all = Promise.all(fillers).finally(() => {
      done = true
    })
    while (!done) {
      const wal = await fs.stat(path.join(dir, 'queue.sqlite-wal')).catch(() => undefined)
      peak = Math.max(peak, wal?.size ?? 0)
      await new Promise((r) => setTimeout(r, 10))
    }
    await all
    assert.ok(peak < 48 * 1024 * 1024, `the WAL grew to ${Math.round(peak / 1024 / 1024)} MB`)
    const store = await open({ dir })
    try {
      assert.equal((await store.stats()).items, 20_000)
    } finally {
      await store.close()
    }
  }))
