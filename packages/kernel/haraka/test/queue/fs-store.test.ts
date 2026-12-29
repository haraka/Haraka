import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { createLogger, HarakaError, type LogRecord, type QueueId } from '#core'
import { waitFor } from '@haraka/testing'
import {
  delivered,
  deferred,
  EventLog,
  readBody,
  remote,
  request,
} from '../../../../../conformance/server/queue/kit.ts'
import { hostOps, serveQueueHost, type HostChannel } from '../../../../../conformance/server/queue/host.ts'
import {
  createFsQueueStore,
  type FsQueueStore,
  type FsQueueStoreOptions,
  type Lease,
  type QueueAdminOp,
  type QueueItem,
  QueuePartitionsError,
  type QueueRecipient,
} from '../../src/queue/index.ts'
import { Heap, partitionOf } from '../../src/queue/fs-store.ts'
import { encodeHeader, formatNative, formatTmp, parseName } from '../../src/queue/qfile.ts'
import { makeV3Queue, SAMPLE_MESSAGE, v3Address, writeV3File } from './fixtures/make-v3-queue.ts'

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'v3-queue')
interface Ctx {
  dir: string
  records: LogRecord[]
  log: EventLog
  open(extra?: Partial<FsQueueStoreOptions>): Promise<FsQueueStore>
}

async function withDir(fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-fs-'))
  const records: LogRecord[] = []
  const logger = createLogger(
    { sinks: [{ format: 'json', write: (r) => records.push(r) }], level: 'debug' },
    { scope: 'worker:1' },
  )
  const log = new EventLog()
  const stores: FsQueueStore[] = []
  const open = async (extra: Partial<FsQueueStoreOptions> = {}) => {
    const s = createFsQueueStore({ dir, log: logger, onAttemptEnd: log.onAttemptEnd, host: 'qhost', ...extra })
    stores.push(s)
    await s.opened
    return s
  }
  try {
    await fn({ dir, records, log, open })
    // 00 §3.2.14: every line carries its queue id or a process scope.
    for (const r of records) assert.ok(r.queue_id || r.scope, `log line without id: ${r.msg}`)
  } finally {
    await Promise.all(stores.map((s) => s.close()))
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const files = async (dir: string) => (await fs.readdir(dir)).sort()
/** Every file under `dir`, as `p<n>/<name>` inside a partition directory. */
const tree = async (dir: string) => (await fs.readdir(dir, { recursive: true })).filter((f) => !/^p\d+$/.test(f)).sort()
const queued = async (dir: string) => (await tree(dir)).filter((f) => parseName(path.basename(f)) !== null)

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

test('v3 queue in place: indexed as remote items with v3 fields; bodies are the bytes after the todo', () =>
  withDir(async ({ dir, open }) => {
    for (const f of await fs.readdir(FIXTURES)) await fs.copyFile(path.join(FIXTURES, f), path.join(dir, f))
    const store = await open()
    const { items } = await store.list({}, { limit: 10 })
    assert.equal(items.length, 5)
    const by = (uniq: string) => items.find((i) => i.id.includes(`.${uniq}.`)) as QueueItem
    const fresh = by('Fresh1')
    assert.deepEqual(fresh.destination, remote('example.com'))
    assert.equal(fresh.traceId, 'A1B2C3D4-0000-4000-8000-000000000001.1')
    assert.equal(fresh.mailFrom.address, 'alice@example.org')
    assert.deepEqual(
      fresh.rcpts.map((r) => [r.address.address, r.status, r.attempts]),
      [['bob@example.com', 'pending', 0]],
    )
    assert.deepEqual(fresh.notes, { spf_mail_result: 'Pass', queue: { wants: 'outbound' } })
    assert.equal(fresh.queuedAt, 1772445600000)
    assert.equal(fresh.size, Buffer.byteLength(SAMPLE_MESSAGE))
    assert.equal(await readBody(await store.body(fresh.id)), SAMPLE_MESSAGE)
    const def = by('Defer2')
    assert.equal(def.destination.domain, 'example.net')
    assert.equal(def.attempts, 2)
    assert.equal(def.nextAttemptAt, 4102444800000)
    assert.deepEqual(
      def.rcpts.map((r) => [r.status, r.attempts]),
      [
        ['deferred', 2],
        ['deferred', 2],
      ],
    )
    assert.equal(by('Bounce').mailFrom.isNull(), true)
    assert.equal(by('ForceT').tlsPolicy?.source, 'v3:force_tls')
    assert.equal(by('ForceT').tlsPolicy?.mode, 'required')
    const real = by('socVUF')
    assert.equal(real.destination.domain, 'cambmail.com')
    assert.deepEqual(real.notes.queue, { wants: 'outbound', next_hop: 'smtp://172.16.15.8' })
    assert.match(await readBody(await store.body(real.id)), /^Received: \(Haraka outbound\)/)
    assert.equal((await store.list({ state: 'deferred' }, { limit: 10 })).items.length, 1)
  }))

test('v3 items: delivered ones are removed, deferred ones rewritten natively with their body', () =>
  withDir(async ({ dir, open, log }) => {
    await makeV3Queue(dir)
    const store = await open()
    const [l1] = await store.lease(remote('example.com'), 1, 60_000)
    await store.complete(l1 as never, (l1 as { item: QueueItem }).item.rcpts.map(delivered))
    assert.equal(
      (await files(dir)).some((f) => f.includes('Fresh1')),
      false,
    )

    assert.equal(await store.retryNow({ domain: 'example.net' }), 1)
    const [l2] = await store.lease(remote('example.net'), 1, 60_000)
    assert.equal(l2?.item.attempts, 2)
    const [carol, dave] = (l2 as { item: QueueItem }).item.rcpts
    await store.defer(l2 as never, Date.now() + 60_000, [delivered(carol as never), deferred(dave as never)])
    assert.deepEqual(
      log.of(l2?.item.id as QueueId).map((e) => [e.event, e.attempt]),
      [
        ['delivered', 3],
        ['deferred', 3],
      ],
    )
    const names = await files(dir)
    assert.equal(
      names.some((f) => f.includes('Defer2') && parseName(f)?.kind === 'v3'),
      false,
    )
    const native = names.map(parseName).filter((p) => p?.kind === 'native')
    assert.equal(native.length, 1)
    assert.equal(native[0]?.kind === 'native' && native[0].name.fmt, 4)

    // A release keeps v3 content under a native name; a restart reads both.
    const [l3] = await store.lease(remote('tls.example'), 1, 60_000)
    await store.release(l3 as never)
    await store.close()
    const again = await open()
    const def = (await again.get(l2?.item.id as QueueId)) as QueueItem
    assert.deepEqual(
      def.rcpts.map((r) => r.status),
      ['delivered', 'deferred'],
    )
    assert.equal(def.attempts, 3)
    assert.equal(await readBody(await again.body(def.id)), SAMPLE_MESSAGE)
    assert.equal(await readBody(await again.body(l3?.item.id as QueueId)), SAMPLE_MESSAGE)
    assert.equal((await again.get(l3?.item.id as QueueId))?.tlsPolicy?.source, 'v3:force_tls')
  }))

test('unreadable files move to error.<name>; unknown names are skipped with one warning', () =>
  withDir(async ({ dir, open, records }) => {
    const t = Date.now()
    await fs.writeFile(path.join(dir, `${t}_${t}_0_1_zero_1_h`), '')
    const todo = { queue_time: t, domain: 'x', rcpt_to: [], mail_from: v3Address('a', 'x'), notes: {}, uuid: 'u' }
    const name = await writeV3File(dir, `${t}_${t}_0_1_short_2_h`, todo, 'body')
    const broken = await fs.readFile(path.join(dir, name))
    broken.writeUInt32BE(broken.readUInt32BE(0) - 3, 0)
    await fs.writeFile(path.join(dir, name), broken)
    await fs.writeFile(path.join(dir, `${t}_${t}_0_1_long_3_h`), Buffer.from([0, 0, 1, 0, 65]))
    const native = (id: string) =>
      formatNative({
        fmt: 4,
        id: id as QueueId,
        rev: 1,
        state: 'R',
        nextAttempt: t,
        attempts: 0,
        expires: 0,
        token: '-',
      })
    await fs.writeFile(path.join(dir, native('badjson')), encodeHeader('{"v":1,'))
    await fs.writeFile(path.join(dir, native('badversion')), encodeHeader('{"v":9}'))
    await fs.writeFile(path.join(dir, native('badshape')), encodeHeader('{"v":1,"id":"badshape"}'))
    const store = await open()
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    const good = await fs.readFile(
      path.join(dir, (await files(dir)).find((f) => f.includes(item?.id as string)) as string),
    )
    await fs.writeFile(path.join(dir, native('otherid')), good)
    await fs.writeFile(path.join(dir, 'README'), 'not a queue file')
    await fs.mkdir(path.join(dir, 'q4_4_dir_1_R_1_0_0_-'))
    const again = await open({ watch: false })
    assert.equal((await again.stats()).items, 1)
    await again.stats()
    const errors = (await files(dir)).filter((f) => f.startsWith('error.'))
    assert.equal(errors.length, 7)
    assert.ok(records.some((r) => r.msg.startsWith('cannot read queue file q4_4_dir_1_R')))
    assert.ok(!records.some((r) => r.msg.startsWith('cannot read queue file q4_4_badshape')))
    assert.equal(records.filter((r) => r.msg.includes('README')).length, 1)
  }))

test('stats: items per class and state (ready, deferred, leased, quarantined), bytes and the oldest', () =>
  withDir(async ({ open }) => {
    const store = await open()
    const one = <T>(xs: readonly T[]): T => xs[0] as T
    const first = one(await store.enqueue(request({ rcpts: ['a@example.com'] })))
    const ready = one(await store.enqueue(request({ rcpts: ['b@example.com'] })))
    const held = one(
      await store.enqueue(
        request({
          rcpts: [
            {
              address: 'c@local.test',
              destination: { class: 'local', domain: 'local.test', transport: 'store', relay: null },
            },
          ],
        }),
      ),
    )
    const later = one(await store.enqueue(request({ rcpts: ['d@example.net'] })))
    const leaseA = one(await store.lease(first.destination, 1, 60_000))
    const leaseD = one(await store.lease(later.destination, 1, 60_000))
    await store.defer(leaseD, Date.now() + 3_600_000, later.rcpts)
    await store.quarantine(held.id, 'test')
    const s = await store.stats()
    assert.equal(s.items, 4)
    assert.equal(s.bytes, first.size + ready.size + held.size + later.size)
    assert.equal(s.oldest, first.queuedAt)
    assert.deepEqual(
      [...s.byClassState].sort((x, y) => x.class.localeCompare(y.class) || x.state.localeCompare(y.state)),
      [
        { class: 'local', state: 'quarantined', count: 1 },
        { class: 'remote', state: 'deferred', count: 1 },
        { class: 'remote', state: 'leased', count: 1 },
        { class: 'remote', state: 'ready', count: 1 },
      ],
    )
    await store.release(leaseA)
  }))

test('open removes temp files of dead processes on this host and old ones from anywhere', () =>
  withDir(async ({ dir, open }) => {
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString()
    const deadOurs = formatTmp(Number(dead), 'qhost_n1', 1)
    const deadV3 = `__tmp__.1_1_0_${dead}_abc_1_qhost`
    const liveOurs = formatTmp(process.pid, 'qhost_n2', 1)
    const otherHost = formatTmp(Number(dead), 'elsewhere_n3', 1)
    const oldOther = formatTmp(Number(dead), 'elsewhere_n4', 1)
    for (const f of [deadOurs, deadV3, liveOurs, otherHost, oldOther]) await fs.writeFile(path.join(dir, f), 'x')
    const old = new Date(Date.now() - 2 * 3_600_000)
    await fs.utimes(path.join(dir, oldOther), old, old)
    await open()
    assert.deepEqual(await files(dir), [liveOurs, otherHost].sort())
  }))

test('two files for one id (a commit cut short): the higher revision wins, the other is removed', () =>
  withDir(async ({ dir, open }) => {
    const store = await open()
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example', 'b@x.example'] }))
    const [l] = await store.lease(remote('x.example'), 1, 60_000)
    await store.defer(l as never, Date.now(), [delivered(item?.rcpts[0] as never)])
    await store.close()
    const [current] = await files(dir)
    const p = parseName(current as string)
    assert.equal(p?.kind === 'native' && p.name.rev, 2)
    const stale = formatNative({
      ...(p?.kind === 'native' ? p.name : ({} as never)),
      rev: 1,
      state: 'C',
      expires: 1,
      token: 'old',
    })
    await fs.writeFile(path.join(dir, stale), 'stale content is never read')
    const lower = formatNative({ ...(p?.kind === 'native' ? p.name : ({} as never)), rev: 0 })
    await fs.writeFile(path.join(dir, lower), 'x')
    const again = await open()
    assert.deepEqual(await files(dir), [current])
    assert.deepEqual(
      (await again.get(item?.id as QueueId))?.rcpts.map((r) => r.status),
      ['delivered', 'deferred'],
    )
  }))

test('an abandoned commit (C past its deadline) ends as one deferred for its lost attempt', () =>
  withDir(async ({ dir, open, log }) => {
    const store = await open()
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    await store.close()
    const [file] = await files(dir)
    const p = parseName(file as string)
    const claim = formatNative({
      ...(p?.kind === 'native' ? p.name : ({} as never)),
      state: 'C',
      expires: Date.now() - 1,
      token: 'dead',
    })
    await fs.rename(path.join(dir, file as string), path.join(dir, claim))
    const again = await open()
    const [lease] = await again.lease(remote('x.example'), 1, 60_000)
    assert.equal(lease?.item.attempts, 1)
    assert.deepEqual(
      log.of(item?.id as QueueId).map((e) => [e.event, e.attempt]),
      [['deferred', 1]],
    )
  }))

test('admin changes wait for another holder to finish its commit', () =>
  withDir(async ({ dir, open }) => {
    const store = await open()
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    await store.close()
    const [file] = await files(dir)
    const p = parseName(file as string)
    const claim = formatNative({
      ...(p?.kind === 'native' ? p.name : ({} as never)),
      state: 'C',
      expires: Date.now() + 60_000,
      token: 'busy',
    })
    await fs.rename(path.join(dir, file as string), path.join(dir, claim))
    const again = await open({ watch: false })
    setTimeout(() => void fs.rename(path.join(dir, claim), path.join(dir, file as string)), 60)
    assert.equal(await again.remove(item?.id as QueueId), true)
    assert.deepEqual(await files(dir), [])
  }))

test('a second store sees enqueues, removals and suspensions through the directory watch', () =>
  withDir(async ({ dir, open }) => {
    const a = await open()
    const [b, watches] = await watching(dir, () => open())
    const toB = <T>(change: () => Promise<T>) => reported(dir, [watches.get('')], change)
    const woke: string[] = []
    b.onReady((d) => woke.push(d.domain))
    const [item] = await toB(() => a.enqueue(request({ rcpts: ['a@x.example'] })))
    await waitFor(() => woke.length > 0, 'a wake-up for the enqueue')
    assert.deepEqual(woke, ['x.example'])
    assert.equal((await b.ready())[0]?.count, 1)
    await toB(() => a.suspend({ class: 'remote', domain: 'x.example' }, null))
    await waitFor(async () => (await b.ready()).length === 0, 'the suspension')
    assert.deepEqual(await b.ready(), [])
    await toB(() => a.suspend({ class: 'remote', domain: 'x.example' }, 0))
    await waitFor(() => woke.length > 1, 'a wake-up for the resumption')
    assert.deepEqual(woke, ['x.example', 'x.example'])
    await toB(async () => {
      const [l] = await a.lease(remote('x.example'), 1, 60_000)
      await a.complete(l as never, (item as QueueItem).rcpts.map(delivered))
    })
    await waitFor(async () => (await b.ready()).length === 0, 'the completion')
    assert.deepEqual(await b.ready(), [])
  }))

test('two stores race for an item: one leases it, the other re-reads its name and follows later changes', () =>
  withDir(async ({ dir, open }) => {
    const [a, aWatches] = await watching(dir, () => open())
    const [b, bWatches] = await watching(dir, () => open())
    const toBoth = <T>(change: () => Promise<T>) => reported(dir, [aWatches.get(''), bWatches.get('')], change)
    const [item] = await toBoth(() => a.enqueue(request({ rcpts: ['a@x.example'] })))
    await waitFor(async () => (await b.ready()).length === 1, 'the enqueue in b')
    const [la, lb] = await toBoth(() =>
      Promise.all([a.lease(remote('x.example'), 1, 60_000), b.lease(remote('x.example'), 1, 60_000)]),
    )
    assert.equal(la.length + lb.length, 1)
    const [winner, loser] = la.length ? [a, b] : [b, a]
    const lease = (la[0] ?? lb[0]) as never
    await waitFor(async () => (await loser.ready()).length === 0, 'the lease in the loser')
    assert.deepEqual(await loser.lease(remote('x.example'), 1, 60_000), [])
    // deferred by the winner: the loser sees it again, not yet due
    await toBoth(() => winner.defer(lease, Date.now() + 3_600_000, [deferred((item as QueueItem).rcpts[0] as never)]))
    await waitFor(async () => (await loser.ready())[0]?.count === 0, 'the deferral in the loser')
    assert.ok(((await loser.ready())[0]?.nextAt as number) > Date.now())
    // a new item for a suspended destination is indexed but not announced
    const woke: string[] = []
    loser.onReady((d) => woke.push(d.domain))
    const y = { class: 'remote', domain: 'y.example' } as const
    await toBoth(() => winner.suspend(y, null))
    await waitFor(async () => (await loser.suspension(y)) !== null, 'the suspension in the loser')
    await toBoth(() => winner.enqueue(request({ rcpts: ['b@y.example'] })))
    await sleep(500)
    assert.deepEqual(woke, [])
    assert.equal((await loser.list({ domain: 'y.example' }, { limit: 10 })).items.length, 1)
  }))

test('without a watch, stale names are healed by rescans: lease, body and rescan interval', () =>
  withDir(async ({ open }) => {
    const a = await open({ watch: false, rescanMs: 0 })
    const b = await open({ watch: false, rescanMs: 30 })
    const [item] = await a.enqueue(request({ rcpts: ['a@x.example'], body: 'B' }))
    await waitFor(async () => (await b.ready()).length > 0, 'a rescan of b')
    const [lb] = await b.lease(remote('x.example'), 1, 60_000)
    assert.ok(lb)
    assert.deepEqual(await a.lease(remote('x.example'), 1, 60_000), [])
    assert.equal(await readBody(await a.body(item?.id as QueueId)), 'B')
    await b.complete(lb as never, (item as QueueItem).rcpts.map(delivered))
    await assert.rejects(a.body(item?.id as QueueId), { code: 'QUEUE_NOT_FOUND' })
    assert.equal(await a.get(item?.id as QueueId), null)
  }))

test('ids: the transaction id when it is file-name safe, else a fresh uuid', () =>
  withDir(async ({ open }) => {
    const store = await open({ fsync: false })
    const req = (txn: string) => ({
      ...request({ rcpts: ['a@x.example', 'b@y.example'] }),
      origin: { session: null, txn: txn as never, remoteIp: null, auth: null },
    })
    const items = await store.enqueue(req('8E6D2D1A-1.1'))
    assert.deepEqual(
      items.map((i) => i.id),
      ['8E6D2D1A-1.1.1', '8E6D2D1A-1.1.2'],
    )
    const dup = await store.enqueue(req('8E6D2D1A-1.1'))
    assert.match(dup[0]?.id as string, /^[0-9A-F-]{36}\.1$/)
    const unsafe = await store.enqueue(req('a_b/c.1'))
    assert.match(unsafe[0]?.id as string, /^[0-9A-F-]{36}\.1$/)
  }))

test('bounce: one item per bounce reason in a domain; it survives a reopen and keys the lease', () =>
  withDir(async ({ open }) => {
    const store = await open({ fsync: false })
    const to = (a: string, bounce?: string) => ({
      address: a,
      destination: { ...remote('x.example'), ...(bounce && { bounce }) },
    })
    const items = await store.enqueue(
      request({ rcpts: [to('a@x.example'), to('b@x.example', 'k1'), to('c@x.example', 'k2')] }),
    )
    assert.deepEqual(
      items.map((i) => [i.destination.bounce, i.rcpts.map((r) => r.address.address)]),
      [
        [undefined, ['a@x.example']],
        ['k1', ['b@x.example']],
        ['k2', ['c@x.example']],
      ],
    )
    await store.close()
    const again = await open({ fsync: false })
    const leased = await again.lease({ ...remote('x.example'), bounce: 'k2' }, 10, 60_000)
    assert.deepEqual(
      leased.map((l) => l.item.rcpts[0]?.address.address),
      ['c@x.example'],
    )
  }))

test('large headers and bodies round-trip', () =>
  withDir(async ({ open }) => {
    const store = await open()
    const notes = { big: 'n'.repeat(100_000) }
    const body = 'b'.repeat(300_000)
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example'], notes, body }))
    const [l] = await store.lease(remote('x.example'), 1, 60_000)
    await store.defer(l as never, Date.now(), [deferred(item?.rcpts[0] as never)])
    await store.close()
    const again = await open()
    assert.equal((await again.get(item?.id as QueueId))?.notes.big, notes.big)
    assert.equal(await readBody(await again.body(item?.id as QueueId)), body)
  }))

test('listener failures are logged, not thrown', () =>
  withDir(async ({ open, records }) => {
    const store = await open({
      onAttemptEnd: () => {
        throw new Error('listener boom')
      },
    })
    store.onReady(() => {
      throw new Error('ready boom')
    })
    const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
    const [l] = await store.lease(remote('x.example'), 1, 60_000)
    await store.complete(l as never, (item as QueueItem).rcpts.map(delivered))
    assert.ok(records.some((r) => r.msg === 'onReady listener failed'))
    assert.ok(records.some((r) => r.msg === 'onAttemptEnd listener failed' && r.queue_id === item?.id))
  }))

test('an unusable directory fails open and every call; a closed store refuses calls', () =>
  withDir(async ({ dir, open }) => {
    const file = path.join(dir, 'not-a-dir')
    await fs.writeFile(file, '')
    const bad = createFsQueueStore({ dir: file })
    await assert.rejects(bad.opened, { code: 'QUEUE_IO' })
    await assert.rejects(bad.stats(), { code: 'QUEUE_IO' })
    await bad.close()
    const store = await open()
    await store.close()
    await store.close()
    await assert.rejects(store.ready(), { code: 'QUEUE_IO' })
  }))

test('the conformance host serves its ops over a channel', async () =>
  withDir(async ({ dir }) => {
    const sent: { id?: number; ok?: boolean; result?: unknown; error?: string; event?: unknown; ready?: boolean }[] = []
    let deliver: (m: never) => void = () => {}
    const channel: HostChannel = {
      send: (m) => sent.push(m as never),
      on: (_e, l) => {
        deliver = l
      },
    }
    const store = await serveQueueHost(path.join(import.meta.dirname, 'fixtures', 'fs-host.ts'), dir, channel)
    try {
      assert.deepEqual(sent.shift(), { ready: true })
      const call = async (id: number, op: string, ...args: unknown[]) => {
        deliver({ id, op, args } as never)
        await waitFor(() => sent.some((m) => m.id === id), `the reply to ${op}`, { timeoutMs: 30_000 })
        return sent.find((m) => m.id === id)
      }
      const ids = (await call(1, 'enqueue', ['a@x.example'], 'body'))?.result as string[]
      assert.equal(ids.length, 1)
      const leased = (await call(2, 'lease', 'x.example', 1, 60_000))?.result as { token: string }[]
      const l = leased[0]
      assert.equal((await call(3, 'finish', l?.token, 'defer'))?.ok, true)
      assert.deepEqual((await call(4, 'drain', 'x.example'))?.result, ids)
      await call(6, 'enqueue', ['b@y.example'], 'body')
      const second = (await call(7, 'lease', 'y.example', 1, 60_000))?.result as { token: string }[]
      assert.equal((await call(8, 'finish', second[0]?.token, 'complete'))?.ok, true)
      assert.equal((await call(5, 'nope'))?.ok, false)
      await waitFor(() => sent.filter((m) => m.event).length >= 3, 'three events', { timeoutMs: 30_000 })
      assert.deepEqual(
        sent.filter((m) => m.event).map((m) => (m.event as { event: string }).event),
        ['deferred', 'delivered', 'delivered'],
      )
    } finally {
      await store.close()
    }
    const ops = hostOps(store)
    assert.equal(typeof ops.drain, 'function')
  }))

const isRoot = process.getuid?.() === 0

test(
  'I/O failures surface as QUEUE_IO and leave the item as it was',
  { skip: isRoot && 'root ignores permissions' },
  () =>
    withDir(async ({ dir, open, log }) => {
      const store = await open()
      const [item] = await store.enqueue(request({ rcpts: ['a@x.example'] }))
      const id = item?.id as QueueId
      const [l] = await store.lease(remote('x.example'), 1, 60_000)
      const file = path.join(dir, (await files(dir))[0] as string)
      // An unreadable file: the claim succeeds, the rewrite fails, the claim is undone and the lease still holds.
      await fs.chmod(file, 0o000)
      await assert.rejects(store.defer(l as never, Date.now(), [deferred(item?.rcpts[0] as never)]), {
        code: 'QUEUE_IO',
      })
      await assert.rejects(store.body(id), { code: 'QUEUE_IO' })
      const peer = await open({ watch: false })
      assert.equal(await peer.get(id), null)
      await fs.chmod(path.join(dir, (await files(dir))[0] as string), 0o644)
      // A read-only directory: nothing can be claimed, written or renamed.
      await fs.chmod(dir, 0o500)
      try {
        await assert.rejects(store.complete(l as never, (item as QueueItem).rcpts.map(delivered)), { code: 'QUEUE_IO' })
        await assert.rejects(store.enqueue(request({ rcpts: ['b@x.example'] })), { code: 'QUEUE_IO' })
        await assert.rejects(store.suspend({ class: 'remote', domain: 'x.example' }, null), { code: 'QUEUE_IO' })
      } finally {
        await fs.chmod(dir, 0o700)
      }
      await store.complete(l as never, (item as QueueItem).rcpts.map(delivered))
      assert.deepEqual(
        log.of(id).map((e) => e.event),
        ['delivered'],
      )
    }),
)

test('a change by another process under a stale index: claims fail cleanly', () =>
  withDir(async ({ dir, open }) => {
    const store = await open({ watch: false, rescanMs: 0, onAttemptEnd: undefined })
    const [a, b] = await Promise.all([
      store.enqueue(request({ rcpts: ['a@x.example'] })),
      store.enqueue(request({ rcpts: ['b@y.example'] })),
    ])
    const [la] = await store.lease(remote('x.example'), 1, 60_000)
    const [lb] = await store.lease(remote('y.example'), 1, 60_000)
    const takeOver = async (id: string) => {
      const f = (await files(dir)).find((n) => n.includes(id)) as string
      const p = parseName(f)
      const to = formatNative({
        ...(p?.kind === 'native' ? p.name : ({} as never)),
        state: 'R',
        expires: 0,
        token: '-',
      })
      await fs.rename(path.join(dir, f), path.join(dir, to))
    }
    await takeOver(a?.[0]?.id as string)
    await assert.rejects(store.release(la as never), { code: 'QUEUE_LEASE_LOST' })
    await takeOver(b?.[0]?.id as string)
    await assert.rejects(store.complete(lb as never, []), { code: 'QUEUE_LEASE_LOST' })
    const [c] = await store.enqueue(request({ rcpts: ['c@z.example'] }))
    await takeOver(c?.id as string)
    const f = (await files(dir)).find((n) => n.includes(c?.id as string)) as string
    await fs.rename(path.join(dir, f), path.join(dir, f.replace('_R_', '_Q_')))
    assert.equal(await store.remove(c?.id as QueueId), false)
    // The failed claims scheduled rescans; the index catches up.
    const domains = async () =>
      (await store.ready())
        .map((r) => r.destination.domain)
        .sort()
        .join()
    await waitFor(async () => (await domains()) === 'x.example,y.example', 'the rescans')
    assert.equal(await domains(), 'x.example,y.example')
  }))

test('a burst of foreign changes is refreshed by one scan; unreadable suspensions and scan failures are logged', () =>
  withDir(async ({ dir, open, records }) => {
    await fs.writeFile(path.join(dir, '.suspended.json'), '{not json')
    const a = await open()
    const b = await open({ rescanMs: 20 })
    assert.ok(records.some((r) => r.msg.startsWith('unreadable .suspended.json')))
    await Promise.all(Array.from({ length: 80 }, (_, i) => a.enqueue(request({ rcpts: [`r${i}@x.example`] }))))
    await waitFor(async () => (await b.ready())[0]?.count === 80, '80 items in b')
    assert.equal((await b.ready())[0]?.count, 80)
    await fs.rm(dir, { recursive: true, force: true })
    await waitFor(() => records.some((r) => r.msg === 'queue scan failed'), 'a failed scan')
    assert.ok(records.some((r) => r.msg === 'queue scan failed'))
    await fs.mkdir(dir)
  }))

test('close() before the directory is indexed leaves no watcher or rescan timer', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-fs-'))
  const store = createFsQueueStore({ dir, rescanMs: 50 })
  await store.close()
  const handles = (process as unknown as { _getActiveHandles(): object[] })._getActiveHandles()
  assert.ok(!handles.some((h) => h.constructor.name === 'FSWatcher'))
  await fs.rm(dir, { recursive: true, force: true })
})

test('Heap: smallest first, in any push order', () => {
  const h = new Heap<number>((a, b) => a < b)
  for (const n of [5, 1, 4, 2, 3, 1]) h.push(n)
  assert.equal(h.peek(), 1)
  const out: number[] = []
  while (h.size) out.push(h.pop() as number)
  assert.deepEqual(out, [1, 1, 2, 3, 4, 5])
  assert.equal(h.pop(), undefined)
  h.push(7)
  h.clear()
  assert.equal(h.size, 0)
})

test('a lease smaller than the backlog takes the highest priority, then the oldest', () =>
  withDir(async ({ open }) => {
    const store = await open()
    const ids: string[] = []
    for (const priority of [0, 3, 0, 9, 3]) {
      const [item] = await store.enqueue(request({ rcpts: [`r${ids.length}@x.example`], priority }))
      ids.push(item?.id as string)
    }
    const leases = await store.lease(remote('x.example'), 3, 60_000)
    assert.deepEqual(
      leases.map((l) => l.item.id),
      [ids[3], ids[1], ids[4]],
    )
    assert.equal((await store.ready())[0]?.count, 2)
  }))

test('the lease index rebuilds when re-indexed entries pile up stale slots', () =>
  withDir(async ({ open }) => {
    const store = await open()
    const [item] = await store.enqueue(request({ rcpts: ['r@x.example'] }))
    const id = item?.id as QueueId
    // each defer leaves a slot behind in the not-yet-due heap once retryNow makes the item due again
    for (let i = 0; i < 70; i++) {
      const [lease] = await store.lease(remote('x.example'), 1, 60_000)
      assert.equal(lease?.item.id, id)
      await store.defer(lease as never, Date.now() + 3_600_000, [deferred(lease?.item.rcpts[0] as never)])
      assert.equal(await store.retryNow({}), 1)
    }
    assert.equal((await store.lease(remote('x.example'), 5, 60_000)).length, 1)
  }))

test('partitioned stores (smtp.ini nodes > 0): each leases its own share, learns a peer enqueue by the watch', () =>
  withDir(async ({ dir, open }) => {
    const [stores, watches] = await watching(dir, () => workers(open, 2))
    const [a, b] = stores as [FsQueueStore, FsQueueStore]
    const woke = { a: 0, b: 0 }
    a.onReady(() => woke.a++)
    b.onReady(() => woke.b++)
    const items: QueueItem[] = []
    await reported(path.join(dir, 'p1'), [watches.get('p1')], async () => {
      for (let i = 0; i < 24; i++) items.push(...(await a.enqueue(request({ rcpts: ['r@x.example'] }))))
    })
    const owner = (id: QueueId) => partitionOf(id, 2)
    const mine = { a: items.filter((i) => owner(i.id) === 0), b: items.filter((i) => owner(i.id) === 1) }
    assert.ok(mine.a.length > 0 && mine.b.length > 0)
    await waitFor(async () => (await b.ready())[0]?.count === mine.b.length, "b's share of the items")
    assert.equal((await a.ready())[0]?.count, mine.a.length)
    assert.equal((await b.ready())[0]?.count, mine.b.length)
    assert.ok(woke.a > 0 && woke.b > 0)
    const la = await a.lease(remote('x.example'), 100, 60_000)
    const lb = await b.lease(remote('x.example'), 100, 60_000)
    assert.deepEqual(la.map((l) => l.item.id).sort(), mine.a.map((i) => i.id).sort())
    assert.deepEqual(lb.map((l) => l.item.id).sort(), mine.b.map((i) => i.id).sort())
    // each item is in its owner's directory; a lease stays in its owner's memory and the file keeps its ready name
    const names = await queued(dir)
    assert.equal(names.length, items.length)
    for (const f of names) {
      const p = parseName(path.basename(f))
      assert.equal(path.dirname(f), `p${partitionOf(p?.kind === 'native' ? p.name.id : '', 2)}`)
      assert.ok(f.includes('_R_'))
    }
    for (const l of lb) await b.complete(l, l.item.rcpts.map(delivered))
    // admin calls see the whole directory, whichever store answers
    assert.equal((await a.stats()).items, mine.a.length)
    const other = mine.a[0] as QueueItem
    assert.equal((await b.get(other.id))?.id, other.id)
    assert.equal((await b.list({}, { limit: 100 })).items.length, mine.a.length)
    // a change through another worker is made by the owner, once its attempt ends
    assert.equal(await b.remove(other.id), 'pending')
    await a.release(la.find((l) => l.item.id === other.id) as Lease)
    assert.equal(await a.get(other.id), null)
  }))

test('partitioned stores: an admin change made through another store leaves a leased item to its holder', () =>
  withDir(async ({ open, log }) => {
    const [a, b] = (await workers(open, 2)) as [FsQueueStore, FsQueueStore]
    const all: QueueItem[] = []
    while (all.filter((i) => partitionOf(i.id, 2) === 0).length < 2 || all.length < 3)
      all.push(...(await a.enqueue(request({ rcpts: ['r@x.example'] }))))
    const leases = await a.lease(remote('x.example'), 2, 60_000)
    assert.equal(leases.length, 2)
    const [kept, removed] = leases as [Lease, Lease]
    // the delivery is under way in a: b's rebind and bounce must not touch it, or it is sent again or bounced
    assert.equal(await b.rebind({ domain: 'x.example' }, 'bulk'), all.length - 2)
    assert.equal(await b.bounceMatching({ domain: 'x.example' }, 'operator bounce'), all.length - 2)
    assert.equal(await b.retryNow({ domain: 'x.example' }), 0)
    await a.complete(kept, kept.item.rcpts.map(delivered))
    assert.deepEqual(
      log.events.filter((e) => e.id === kept.item.id).map((e) => e.end.event),
      ['delivered'],
    )
    // removing a leased item waits for its attempt: the holder records the outcome, then the item goes
    assert.equal(await b.remove(removed.item.id), 'pending')
    assert.deepEqual(
      log.events.filter((e) => e.id === removed.item.id),
      [],
    )
    await a.complete(removed, removed.item.rcpts.map(delivered))
    assert.deepEqual(
      log.events.filter((e) => e.id === removed.item.id).map((e) => [e.end.event, e.end.attempt]),
      [['delivered', 1]],
    )
    assert.equal((await b.list({}, { limit: 100 })).items.length, all.length - 2)
    const [quarantined] = all.filter((i) => i.id !== kept.item.id && i.id !== removed.item.id)
    await b.quarantine((quarantined as QueueItem).id, 'operator')
    assert.equal((await a.get((quarantined as QueueItem).id))?.quarantined?.reason, 'operator')
    // the owner's error reaches the caller
    let missing = 'missing.0'
    for (let i = 1; partitionOf(missing, 2) !== 0; i++) missing = `missing.${i}`
    await assert.rejects(b.quarantine(missing as QueueId, 'operator'), { code: 'QUEUE_NOT_FOUND' })
  }))

/** Two recipients for `x.example`, owned by partition `index` of `count` (or any, without a count). */
async function twoRcpts(store: FsQueueStore, index = 0, count = 1): Promise<QueueItem> {
  for (;;) {
    const [item] = await store.enqueue(request({ rcpts: ['r1@x.example', 'r2@x.example'] }))
    if (partitionOf((item as QueueItem).id, count) === index) return item as QueueItem
  }
}

const statuses = (item: QueueItem | null) => item?.rcpts.map((r) => `${r.address.user}=${r.status}`)

/**
 * The deferred admin change, for one store holding the lease (`holder`) and the store the operator asked (`via`): the
 * attempt in flight records its outcome first, then the change applies to the recipients still undelivered.
 */
async function adminDuringAttempt(
  holder: FsQueueStore,
  via: FsQueueStore,
  log: EventLog,
  index: number,
  count: number,
) {
  const items = [await twoRcpts(holder, index, count), await twoRcpts(holder, index, count)]
  const leases = await holder.lease(remote('x.example'), 2, 60_000)
  assert.equal(leases.length, 2)
  const [q, rm] = items.map((i) => leases.find((l) => l.item.id === i.id) as Lease) as [Lease, Lease]
  await via.quarantine(q.item.id, 'operator')
  assert.equal(await via.remove(rm.item.id), 'pending')
  assert.equal(await via.remove(rm.item.id), false, 'one removal')
  // still the holder's: no lost attempt, and nothing to lease again
  assert.deepEqual(
    log.events.filter((e) => e.id === q.item.id || e.id === rm.item.id),
    [],
  )
  assert.deepEqual(await holder.lease(remote('x.example'), 5, 60_000), [])
  for (const l of [q, rm]) {
    const [r1, r2] = l.item.rcpts as [QueueRecipient, QueueRecipient]
    await holder.defer(l, Date.now() + 3_600_000, [delivered(r1), deferred(r2)])
    assert.deepEqual(
      log.of(l.item.id).map((e) => e.event),
      ['delivered', 'deferred'],
    )
  }
  assert.equal(await holder.get(rm.item.id), null)
  const held = (await holder.get(q.item.id)) as QueueItem
  assert.equal(held.quarantined?.reason, 'operator')
  assert.deepEqual(statuses(held), ['r1=delivered', 'r2=deferred'])
  // retried later, the quarantined item sends only what was not delivered
  assert.equal(await via.retryNow({ state: 'quarantined' }), 1)
  const [again] = await holder.lease(remote('x.example'), 5, 60_000)
  assert.deepEqual(statuses(again?.item ?? null), ['r1=delivered', 'r2=deferred'])
  await holder.complete(again as Lease, [delivered(again?.item.rcpts[1] as QueueRecipient)])
  assert.deepEqual(
    log.of(q.item.id).flatMap((e) => (e.event === 'delivered' ? e.report.delivered.map((r) => r.address.user) : [])),
    ['r1', 'r2'],
  )
}

test('remove and quarantine of an item under delivery wait for its attempt: from its owner', () =>
  withDir(async ({ open, log }) => {
    const [a] = (await workers(open, 2)) as [FsQueueStore, FsQueueStore]
    await adminDuringAttempt(a, a, log, 0, 2)
  }))

test('remove and quarantine of an item under delivery wait for its attempt: from another partition', () =>
  withDir(async ({ open, log }) => {
    const [a, b] = (await workers(open, 2)) as [FsQueueStore, FsQueueStore]
    await adminDuringAttempt(a, b, log, 0, 2)
  }))

test('remove and quarantine of an item under delivery wait for its attempt: single process', () =>
  withDir(async ({ open, log }) => {
    const store = await open({ exclusive: true, watch: false })
    await adminDuringAttempt(store, store, log, 0, 1)
  }))

/**
 * A remove and a quarantine accepted during an attempt, then its holder crashes (closed with the lease held): the
 * holder that starts next makes both before it leases anything, and sends nothing again.
 */
async function adminThenCrash(
  open: Ctx['open'],
  records: LogRecord[],
  dir: string,
  opts: Partial<FsQueueStoreOptions>,
  via: (holder: FsQueueStore) => Promise<FsQueueStore>,
) {
  const holder = await open(opts)
  const [index, count] = opts.partition ? [opts.partition.index, opts.partition.count] : [0, 1]
  const q = await twoRcpts(holder, index, count)
  const rm = await twoRcpts(holder, index, count)
  assert.equal((await holder.lease(remote('x.example'), 2, 3_600_000)).length, 2)
  const asked = await via(holder)
  await asked.quarantine(q.id, 'operator')
  assert.equal(await asked.remove(rm.id), 'pending')
  await holder.close()
  const next = await open(opts)
  assert.equal(await next.get(rm.id), null)
  const held = (await next.get(q.id)) as QueueItem
  assert.equal(held.quarantined?.reason, 'operator')
  assert.deepEqual(statuses(held), ['r1=pending', 'r2=pending'])
  assert.deepEqual(await next.lease(remote('x.example'), 5, 60_000), [])
  assert.deepEqual(
    (await fs.readdir(dir, { recursive: true })).filter((f) => f.endsWith('.admin')),
    [],
  )
  assert.ok(!records.some((r) => r.msg.includes('.admin')), 'markers are not queue files')
}

test('a deferred remove and quarantine survive a crash of the holder: single process', () =>
  withDir(async ({ dir, open, records }) => {
    await adminThenCrash(open, records, dir, { exclusive: true, watch: false }, async (s) => s)
  }))

test('a deferred remove and quarantine survive a crash of the holder: asked through another partition', () =>
  withDir(async ({ dir, open, records }) => {
    const stores: FsQueueStore[] = []
    const admin = (n: number, op: QueueAdminOp, args: readonly unknown[]) =>
      (stores[n] as FsQueueStore).applyAdmin(op, structuredClone(args))
    await adminThenCrash(open, records, dir, { partition: { index: 0, count: 2 }, admin }, async (holder) => {
      stores[0] = holder
      stores[1] = await open({ partition: { index: 1, count: 2 }, admin })
      return stores[1]
    })
  }))

test('a deferred admin change applies when the attempt ends without an outcome: release or lost lease', () =>
  withDir(async ({ open, log }) => {
    const store = await open({ exclusive: true, watch: false })
    const released = await twoRcpts(store)
    const [l1] = await store.lease(remote('x.example'), 1, 60_000)
    await store.quarantine(released.id, 'operator')
    await store.remove(released.id)
    await store.quarantine(released.id, 'after the removal')
    await store.release(l1 as Lease)
    assert.equal(await store.get(released.id), null)
    const expired = await twoRcpts(store)
    const [l2] = await store.lease(remote('x.example'), 1, 50)
    assert.equal(l2?.item.id, expired.id)
    await store.quarantine(expired.id, 'stuck')
    await waitFor(async () => (await store.get(expired.id))?.quarantined !== undefined, 'the lost attempt')
    assert.deepEqual(statuses(await store.get(expired.id)), ['r1=pending', 'r2=pending'])
    assert.deepEqual(
      log.of(expired.id).map((e) => [e.event, e.attempt]),
      [['deferred', 1]],
    )
    // all delivered: the deferred change has nothing left to apply to
    const done = await twoRcpts(store)
    const [l3] = await store.lease(remote('x.example'), 1, 60_000)
    await store.quarantine(done.id, 'operator')
    await store.complete(l3 as Lease, (l3 as Lease).item.rcpts.map(delivered))
    assert.equal(await store.get(done.id), null)
  }))

test('a lease that runs out while an admin change to its item is recorded ends at once and applies the change', () =>
  withDir(async ({ open, log, records }) => {
    let now = 1_700_000_000_000
    // The first reading after `onRead` is armed is the in-flight check of the quarantine; it still sees the lease.
    // Every later reading sees it expired, and a sweep starts while the quarantine holds the item.
    let onRead: (() => void) | undefined
    const clock = {
      now: () => {
        const at = now
        const run = onRead
        onRead = undefined
        if (run) {
          now += 60_000
          run()
        }
        return at
      },
      monotonic: () => now,
    }
    const store = await open({ exclusive: true, watch: false, clock })
    const item = await twoRcpts(store)
    assert.equal((await store.lease(remote('x.example'), 1, 10_000)).length, 1)
    let sweep: Promise<unknown> = Promise.resolve()
    onRead = () => {
      sweep = store.ready()
    }
    await store.quarantine(item.id, 'operator')
    assert.ok(records.some((r) => r.msg === 'quarantine deferred until the current attempt ends'))
    await sweep
    assert.equal((await store.get(item.id))?.quarantined?.reason, 'operator')
    assert.deepEqual(
      log.of(item.id).map((e) => [e.event, e.attempt]),
      [['deferred', 1]],
    )
  }))

test(
  'a deferred admin change that fails is logged, and the item stays as its attempt left it',
  { skip: isRoot && 'root ignores permissions' },
  () =>
    withDir(async ({ dir, open, records }) => {
      const store = await open({ exclusive: true, watch: false })
      const item = await twoRcpts(store)
      const [l] = await store.lease(remote('x.example'), 1, 60_000)
      await store.quarantine(item.id, 'operator')
      // the release is a rename, which needs no read; the quarantine's rewrite reads the file
      const itemFile = async () =>
        path.join(dir, (await files(dir)).find((f) => f.includes(item.id) && !f.endsWith('.admin')) as string)
      const file = await itemFile()
      await fs.chmod(file, 0o000)
      try {
        await store.release(l as Lease)
      } finally {
        await fs.chmod(await itemFile(), 0o644)
      }
      assert.ok(records.some((r) => r.msg === 'deferred quarantine failed'))
      assert.equal((await store.get(item.id))?.quarantined, undefined)
      assert.equal((await store.lease(remote('x.example'), 1, 60_000))[0]?.item.id, item.id)
    }),
)

test('markers at open: an unreadable one, one whose item is gone and one already made are removed', () =>
  withDir(async ({ dir, open, records }) => {
    const first = await open({ exclusive: true, watch: false })
    const item = await twoRcpts(first)
    await first.quarantine(item.id, 'operator')
    await first.close()
    const markers = {
      'bad.admin': 'not json',
      'null.admin': 'null',
      'other.admin': '{"op":"reroute"}',
      'noreason.admin': '{"op":"quarantine"}',
      'gone.admin': '{"op":"remove"}',
      [`${item.id}.admin`]: '{"op":"quarantine","reason":"again"}',
    }
    for (const [name, text] of Object.entries(markers)) await fs.writeFile(path.join(dir, name), text)
    const again = await open({ exclusive: true, watch: false })
    assert.deepEqual(
      (await fs.readdir(dir)).filter((f) => f.endsWith('.admin')),
      [],
    )
    assert.equal((await again.get(item.id))?.quarantined?.reason, 'operator')
    assert.deepEqual(
      records
        .filter((r) => r.msg.startsWith('unreadable'))
        .map((r) => r.msg)
        .sort(),
      [
        'unreadable bad.admin, removed',
        'unreadable noreason.admin, removed',
        'unreadable null.admin, removed',
        'unreadable other.admin, removed',
      ],
    )
  }))

test(
  'a deferred change that cannot be recorded fails the admin call; a marker that cannot be removed is logged',
  { skip: isRoot && 'root ignores permissions' },
  () =>
    withDir(async ({ dir, open, records }) => {
      const store = await open({ exclusive: true, watch: false })
      const item = await twoRcpts(store)
      const [l] = await store.lease(remote('x.example'), 1, 60_000)
      await fs.chmod(dir, 0o500)
      try {
        await assert.rejects(store.quarantine(item.id, 'operator'), { code: 'QUEUE_IO' })
      } finally {
        await fs.chmod(dir, 0o700)
      }
      await store.quarantine(item.id, 'operator')
      // a marker that is a directory cannot be unlinked
      const marker = path.join(dir, `${item.id}.admin`)
      await fs.rm(marker)
      await fs.mkdir(marker)
      await store.release(l as Lease)
      assert.equal((await store.get(item.id))?.quarantined?.reason, 'operator')
      assert.ok(records.some((r) => r.msg === `removing ${item.id}.admin failed`))
    }),
)

test('a fan-out admin change reports each partition: the local share applied, a dead owner failed', () =>
  withDir(async ({ open }) => {
    const dead = new HarakaError('QUEUE_IO', 'queue partition 0: owner not responding', { temporary: true })
    const b = await open({
      partition: { index: 1, count: 2 },
      admin: async () => {
        throw dead
      },
    })
    const own = await twoRcpts(b, 1, 2)
    const [l] = await b.lease(remote('x.example'), 1, 60_000)
    await b.defer(l as Lease, Date.now() + 3_600_000, (l as Lease).item.rcpts.map(deferred))
    const err = await b.retryNow({}).then(
      () => assert.fail('a dead owner fails the call'),
      (e: unknown) => e as QueuePartitionsError,
    )
    assert.ok(err instanceof QueuePartitionsError)
    assert.equal(err.code, 'QUEUE_IO')
    assert.equal(err.temporary, true)
    assert.deepEqual(err.partitions, [
      { partition: 1, count: 1 },
      { partition: 0, error: 'queue partition 0: owner not responding' },
    ])
    assert.match(err.message, /partition 1: 1 applied; partition 0 failed: queue partition 0: owner not responding/)
    // the local share is done when the call answers
    assert.equal((await b.lease(remote('x.example'), 1, 60_000))[0]?.item.id, own.id)
  }))

test('partitioned stores: without a route to the owner, an admin change of its items fails', () =>
  withDir(async ({ open }) => {
    const a = await open({ partition: { index: 0, count: 2 } })
    const b = await open({ partition: { index: 1, count: 2 } })
    const item = await enqueueFor(a, 0, 2)
    await assert.rejects(b.remove(item.id), { code: 'QUEUE_IO', message: 'queue partition 0: no route to its owner' })
    assert.equal((await a.get(item.id))?.id, item.id)
  }))

/** Partitioned stores of one queue, each reaching the others' `applyAdmin` as the supervisor's relay does. */
async function workers(open: Ctx['open'], count: number): Promise<FsQueueStore[]> {
  const stores: FsQueueStore[] = []
  const admin = (n: number, op: QueueAdminOp, args: readonly unknown[]) =>
    (stores[n] as FsQueueStore).applyAdmin(op, structuredClone(args))
  for (let index = 0; index < count; index++) stores.push(await open({ partition: { index, count }, admin }))
  return stores
}

type WatchListener = (event: string, name: string | null) => void

/**
 * Runs `start`, keeping the listener of each watch it starts by the directory watched, relative to `dir`; a later watch
 * of a directory replaces the earlier. On macOS a watch event can come late, without a name (a rescan, no refresh) or
 * not at all, so a test that needs one calls the listener itself.
 */
async function watching<T>(dir: string, start: () => Promise<T>): Promise<[T, Map<string, WatchListener>]> {
  const listeners = new Map<string, WatchListener>()
  const watch = fsSync.watch
  fsSync.watch = ((p: string, listener: WatchListener) => {
    listeners.set(path.relative(dir, p), listener)
    return watch(p, listener)
  }) as typeof watch
  syncBuiltinESMExports()
  try {
    return [await start(), listeners]
  } finally {
    fsSync.watch = watch
    syncBuiltinESMExports()
  }
}

/** Runs `change`, then calls each listener with every name in `watched` before or after it, as a reporting watch would. */
async function reported<T>(
  watched: string,
  listeners: readonly (WatchListener | undefined)[],
  change: () => Promise<T>,
): Promise<T> {
  const before = await fs.readdir(watched)
  const result = await change()
  for (const name of new Set([...before, ...(await fs.readdir(watched))]))
    for (const listener of listeners) listener?.('rename', name)
  return result
}

/** An item of `store`'s enqueue that partition `index` of `count` owns. */
async function enqueueFor(store: FsQueueStore, index: number, count: number): Promise<QueueItem> {
  for (;;) {
    const [item] = await store.enqueue(request({ rcpts: ['r@x.example'] }))
    if (partitionOf((item as QueueItem).id, count) === index) return item as QueueItem
  }
}

test('partitioned stores: each watches its own directory, and the root for suspensions only', () =>
  withDir(async ({ dir, open }) => {
    const watched: { dir: string; events: string[]; listener: WatchListener }[] = []
    const watch = fsSync.watch
    fsSync.watch = ((p: string, listener: WatchListener) => {
      const w = { dir: p, events: [] as string[], listener }
      watched.push(w)
      return watch(p, (event, name) => {
        if (!name?.startsWith('__tmp__.')) w.events.push(String(name))
        listener(event, name)
      })
    }) as typeof watch
    syncBuiltinESMExports()
    let a: FsQueueStore
    let b: FsQueueStore
    try {
      a = await open({ partition: { index: 0, count: 2 } })
      b = await open({ partition: { index: 1, count: 2 } })
    } finally {
      fsSync.watch = watch
      syncBuiltinESMExports()
    }
    assert.deepEqual((await fs.readdir(dir)).sort(), ['p0', 'p1'])
    assert.deepEqual(watched.map((w) => path.relative(dir, w.dir)).sort(), ['', '', 'p0', 'p1'])
    const items: QueueItem[] = []
    while (items.length < 4) items.push(await enqueueFor(a, 0, 2))
    const leases = await a.lease(remote('x.example'), 10, 60_000)
    assert.ok(leases.length >= items.length)
    for (const l of leases) await a.complete(l, l.item.rcpts.map(delivered))
    await sleep(300)
    // a's own items: no event anywhere but its own directory's watch
    const named = (w: (typeof watched)[number]) => w.events.filter((e) => items.some((i) => e.includes(i.id)))
    for (const w of watched) if (path.relative(dir, w.dir) !== 'p0') assert.deepEqual(named(w), [], w.dir)
    const bRoot = watched.filter((w) => w.dir === dir).at(-1)?.listener
    assert.ok(bRoot)
    await reported(dir, [bRoot], () => a.suspend({ class: 'remote', domain: 'y.example' }, null))
    await waitFor(async () => (await b.suspension({ class: 'remote', domain: 'y.example' })) !== null, 'the suspension')
  }))

test('an enqueue is durable in the directory of the worker that took it; a scan finishes a move cut short', () =>
  withDir(async ({ dir, open, records }) => {
    const a = await open({ partition: { index: 0, count: 2 }, rescanMs: 50 })
    const b = await open({ partition: { index: 1, count: 2 }, rescanMs: 50 })
    // the owner's directory is gone for a moment: the move fails, the enqueue does not
    await fs.rename(path.join(dir, 'p1'), path.join(dir, 'p1.away'))
    let item: QueueItem | undefined
    try {
      while (!item) {
        const [i] = await a.enqueue(request({ rcpts: ['r@x.example'] }))
        if (partitionOf((i as QueueItem).id, 2) === 1) item = i
      }
      assert.ok((await queued(dir)).some((f) => f.startsWith('p0/') && f.includes(item?.id as string)))
      assert.ok(records.some((r) => r.queue_id === item?.id && String(r.msg).startsWith('left in p0/')))
    } finally {
      await fs.rename(path.join(dir, 'p1.away'), path.join(dir, 'p1'))
    }
    await waitFor(async () => (await b.ready())[0]?.count !== undefined, "the item in b's directory")
    const leases = await b.lease(remote('x.example'), 100, 60_000)
    assert.ok(leases.some((l) => l.item.id === item?.id))
    assert.ok((await queued(dir)).every((f) => !f.includes(item?.id as string) || f.startsWith('p1/')))
  }))

test('partitioned stores move a flat queue into their directories, finishing a move cut short', () =>
  withDir(async ({ dir, open, log }) => {
    const flat = await open({ exclusive: true, watch: false })
    const items: QueueItem[] = []
    for (let i = 0; i < 12; i++) items.push(...(await flat.enqueue(request({ rcpts: [`r${i}@x.example`] }))))
    await flat.close()
    const owner = (f: string) => {
      const p = parseName(path.basename(f))
      return partitionOf(p?.kind === 'native' ? p.name.id : '', 2)
    }
    // a start cut short: one file already moved
    const [first, held, abandoned] = await files(dir)
    await fs.mkdir(path.join(dir, `p${owner(first as string)}`))
    await fs.rename(path.join(dir, first as string), path.join(dir, `p${owner(first as string)}`, first as string))
    // a lease of a process still running stays where its holder finds it; an expired one moves and is retried
    const leased = (f: string, expires: number) => {
      const p = parseName(f)
      return formatNative({ ...(p?.kind === 'native' ? p.name : ({} as never)), state: 'L', expires, token: 'old' })
    }
    const live = leased(held as string, Date.now() + 60_000)
    await fs.rename(path.join(dir, held as string), path.join(dir, live))
    await fs.rename(path.join(dir, abandoned as string), path.join(dir, leased(abandoned as string, 1)))
    const stores = [
      await open({ partition: { index: 0, count: 2 } }),
      await open({ partition: { index: 1, count: 2 } }),
    ]
    assert.deepEqual(
      (await queued(dir)).filter((f) => !f.includes('/')),
      [live],
    )
    for (const f of await queued(dir)) if (f.includes('/')) assert.equal(path.dirname(f), `p${owner(f)}`)
    const leases = [
      ...(await (stores[0] as FsQueueStore).lease(remote('x.example'), 100, 60_000)),
      ...(await (stores[1] as FsQueueStore).lease(remote('x.example'), 100, 60_000)),
    ]
    assert.equal(leases.length, items.length - 1)
    assert.equal(new Set(leases.map((l) => l.item.id)).size, items.length - 1)
    const abandonedId = (parseName(abandoned as string) as { name: { id: string } }).name.id
    assert.deepEqual(
      log.events.map((e) => [e.id, e.end.event]),
      [[abandonedId, 'deferred']],
    )
    // the running holder ends its attempt in place
    await fs.unlink(path.join(dir, live))
    assert.equal((await (stores[0] as FsQueueStore).stats()).items, items.length - 1)
  }))

test('a change of worker count moves each item to its new partition, none lost or leased twice', () =>
  withDir(async ({ dir, open }) => {
    const ids: QueueId[] = []
    const first = [await open({ partition: { index: 0, count: 2 } }), await open({ partition: { index: 1, count: 2 } })]
    for (let i = 0; i < 30; i++)
      for (const item of await (first[i % 2] as FsQueueStore).enqueue(request({ rcpts: [`r${i}@x.example`] })))
        ids.push(item.id)
    for (const s of first) await s.close()
    for (const count of [3, 2, 1]) {
      const [stores, listeners] = await watching(dir, async () => {
        const opened: FsQueueStore[] = []
        for (let index = 0; index < count; index++) opened.push(await open({ partition: { index, count } }))
        return opened
      })
      for (const f of await queued(dir)) {
        const p = parseName(path.basename(f))
        assert.equal(path.dirname(f), `p${partitionOf(p?.kind === 'native' ? p.name.id : '', count)}`, f)
      }
      // an item another store moved in after this one's open arrives by the watch
      for (let index = 0; index < count; index++) {
        const home = `p${index}`
        for (const name of await fs.readdir(path.join(dir, home))) listeners.get(home)?.('rename', name)
      }
      const indexed = async () => {
        let n = 0
        for (const s of stores) n += (await s.ready())[0]?.count ?? 0
        return n === ids.length
      }
      await waitFor(indexed, `${ids.length} items indexed by ${count} stores`)
      const leased: QueueId[] = []
      for (const [index, s] of stores.entries()) {
        const leases = await s.lease(remote('x.example'), 100, 60_000)
        assert.ok(leases.every((l) => partitionOf(l.item.id, count) === index))
        leased.push(...leases.map((l) => l.item.id))
        for (const l of leases) await s.release(l)
      }
      assert.deepEqual(leased.sort(), [...ids].sort())
      for (const s of stores) await s.close()
    }
  }))

test('v3 queue files move into the partitions with their names and are delivered from there', () =>
  withDir(async ({ dir, open }) => {
    const v3 = await makeV3Queue(dir)
    const stores = [
      await open({ partition: { index: 0, count: 2 } }),
      await open({ partition: { index: 1, count: 2 } }),
    ]
    const moved = await queued(dir)
    assert.deepEqual(moved.map((f) => path.basename(f)).sort(), [...v3].sort())
    assert.ok(moved.every((f) => /^p[01]\//.test(f)))
    assert.equal((await (stores[1] as FsQueueStore).list({}, { limit: 10 })).items.length, v3.length)
    let delivered1 = 0
    for (const s of stores) {
      const [l] = await s.lease(remote('example.com'), 1, 60_000)
      if (!l) continue
      assert.equal(await readBody(await s.body(l.item.id)), SAMPLE_MESSAGE)
      await s.complete(l, l.item.rcpts.map(delivered))
      delivered1++
    }
    assert.equal(delivered1, 1)
    assert.equal((await queued(dir)).length, v3.length - 1)
  }))

test('switching between exclusive or shared and partitioned moves the queue both ways', () =>
  withDir(async ({ dir, open }) => {
    let total = 0
    for (const flat of [{ exclusive: true, watch: false }, {}]) {
      const parts = [
        await open({ partition: { index: 0, count: 2 } }),
        await open({ partition: { index: 1, count: 2 } }),
      ]
      assert.equal((await queued(dir)).filter((f) => !f.includes('/')).length, 0)
      for (let i = 0; i < 8; i++) await (parts[0] as FsQueueStore).enqueue(request({ rcpts: [`r${i}@x.example`] }))
      total += 8
      for (const s of parts) await s.close()
      const store = await open(flat)
      assert.equal((await queued(dir)).filter((f) => !f.includes('/')).length, total)
      const leases = await store.lease(remote('x.example'), 100, 60_000)
      assert.equal(leases.length, total)
      // exclusive leases stay in memory; shared ones are renames
      assert.equal((await files(dir)).filter((f) => f.includes('_L_')).length, 'exclusive' in flat ? 0 : total)
      for (const l of leases) await store.release(l)
      await store.close()
    }
  }))

/** The queue files under `dir` that `fn` opens, and the directories it lists, relative to `dir`. */
async function fsCalls(dir: string, fn: () => Promise<unknown>): Promise<{ opened: string[]; listed: string[] }> {
  const calls = { opened: [] as string[], listed: [] as string[] }
  const { open, readdir } = fs
  const record = (to: string[], p: unknown) => {
    const rel = path.relative(dir, String(p))
    if (!rel.startsWith('..') && !path.basename(rel).startsWith('__tmp__.')) to.push(rel)
  }
  fs.open = ((p: Parameters<typeof open>[0], ...rest: unknown[]) => {
    record(calls.opened, p)
    return (open as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof open
  fs.readdir = ((p: Parameters<typeof readdir>[0], ...rest: unknown[]) => {
    record(calls.listed, p)
    return (readdir as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof readdir
  try {
    await fn()
  } finally {
    fs.open = open
    fs.readdir = readdir
  }
  calls.opened = calls.opened.filter((f) => parseName(path.basename(f)) !== null)
  return calls
}

const idOfFile = (f: string) => {
  const p = parseName(path.basename(f))
  return (p?.kind === 'native' ? p.name.id : p?.id) as QueueId
}

test('a partitioned store reads only its own directory, at open and in its rescans', () =>
  withDir(async ({ dir, open }) => {
    const first = await workers(open, 2)
    for (let i = 0; i < 20; i++) await (first[0] as FsQueueStore).enqueue(request({ rcpts: ['r@x.example'] }))
    for (const s of first) await s.close()
    const own = (await queued(dir)).filter((f) => f.startsWith('p0/'))
    assert.ok(own.length > 0 && own.length < 20)
    let a: FsQueueStore | undefined
    const calls = await fsCalls(dir, async () => {
      a = await open({ partition: { index: 0, count: 2 }, rescanMs: 10 })
      await sleep(100)
    })
    assert.deepEqual(
      calls.opened.filter((f) => !f.startsWith('p0/')),
      [],
    )
    assert.deepEqual(new Set(calls.opened), new Set(own))
    assert.deepEqual(new Set(calls.listed), new Set(['', 'p0']))
    assert.equal((await (a as FsQueueStore).ready())[0]?.count, own.length)
  }))

test('close waits for a watch refresh in flight; the store reads nothing after it', () =>
  withDir(async ({ dir, open }) => {
    const [[a, b], listeners] = await watching(dir, () => workers(open, 2))
    const { stat } = fs
    const held = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<void>()
    // holds b's refresh of the item a moves into p1/, between its stat and its read
    fs.stat = (async (p: Parameters<typeof stat>[0], ...rest: unknown[]) => {
      if (path.relative(dir, String(p)).startsWith(`p1${path.sep}`)) {
        reached.resolve()
        await held.promise
      }
      return (stat as (...a: unknown[]) => unknown)(p, ...rest)
    }) as typeof stat
    try {
      const item = await enqueueFor(a as FsQueueStore, 1, 2)
      const name = (await fs.readdir(path.join(dir, 'p1'))).find((f) => idOfFile(f) === item.id) as string
      const notify = listeners.get('p1')
      assert.ok(notify && name)
      notify('rename', name)
      await reached.promise
      const closing = (b as FsQueueStore).close()
      held.resolve()
      await closing
    } finally {
      fs.stat = stat
    }
    const late = await fsCalls(dir, () => sleep(50))
    assert.deepEqual(late.opened, [])
  }))

test('a partitioned store moves foreign items to their owners by name, without reading them', () =>
  withDir(async ({ dir, open }) => {
    const flat = await open({ exclusive: true, watch: false })
    for (let i = 0; i < 24; i++) await flat.enqueue(request({ rcpts: [`r${i}@x.example`] }))
    await flat.close()
    // a flat queue, a move cut short, and the directories of three workers before a change to two
    const names = await files(dir)
    for (const p of ['p0', 'p1', 'p2']) await fs.mkdir(path.join(dir, p))
    for (const [i, name] of names.entries()) {
      const to = ['', 'p0/', 'p1/', 'p2/'][i % 4] as string
      await fs.rename(path.join(dir, name), path.join(dir, to + name))
    }
    const before = await queued(dir)
    const owner = (f: string) => partitionOf(idOfFile(f), 2)
    let a: FsQueueStore | undefined
    let watches = new Map<string, WatchListener>()
    const calls = await fsCalls(dir, async () => {
      ;[a, watches] = await watching(dir, () => open({ partition: { index: 0, count: 2 } }))
    })
    assert.deepEqual(
      calls.opened.filter((f) => owner(f) !== 0),
      [],
    )
    assert.deepEqual(
      calls.listed.filter((d) => d === 'p1'),
      [],
    )
    const after = await queued(dir)
    for (const f of before) {
      const base = path.basename(f)
      const where = path.dirname(f)
      // p1/ is its live owner's to sort out; the other directories have none
      const expected = owner(f) === 0 ? (where === 'p1' ? f : `p0/${base}`) : where === 'p0' ? `p1/${base}` : f
      assert.ok(after.includes(expected), `${f} -> ${expected}`)
    }
    // a learns by its watch of the items b's open moves into p0/
    const b = await reported(path.join(dir, 'p0'), [watches.get('p0')], () =>
      open({ partition: { index: 1, count: 2 } }),
    )
    await waitFor(async () => (await queued(dir)).every((f) => path.dirname(f) === `p${owner(f)}`), 'every item home')
    const ready = async (s: FsQueueStore) => (await s.ready())[0]?.count ?? 0
    await waitFor(async () => (await ready(a as FsQueueStore)) + (await ready(b)) === names.length, 'all indexed')
  }))

test('partitioned stores: admin reads see every partition and keep none of the others', () =>
  withDir(async ({ dir, open }) => {
    const [a, b] = (await workers(open, 2)) as [FsQueueStore, FsQueueStore]
    const items: QueueItem[] = []
    for (let i = 0; i < 20; i++) items.push(...(await a.enqueue(request({ rcpts: ['r@x.example'] }))))
    const theirs = items.filter((i) => partitionOf(i.id, 2) === 0)
    const other = theirs[0] as QueueItem
    // an unreadable file of a's, where no worker's scan has reached it yet: its owner deals with it, a reader skips it
    let id = 'junk.0'
    for (let i = 1; partitionOf(id, 2) !== 0; i++) id = `junk.${i}`
    const junk = path.join(
      'p2',
      formatNative({
        fmt: 4,
        id: id as QueueId,
        rev: 1,
        state: 'R',
        nextAttempt: 0,
        attempts: 0,
        expires: 0,
        token: '-',
      }),
    )
    await fs.mkdir(path.join(dir, 'p2'))
    await fs.writeFile(path.join(dir, junk), 'junk')
    for (let read = 0; read < 2; read++) {
      const calls = await fsCalls(dir, async () => {
        assert.equal((await b.list({}, { limit: 100 })).items.length, 20)
        assert.equal((await b.stats()).items, 20)
        assert.equal((await b.summary('domain', {}, { limit: 10 })).groups[0]?.ready, 20)
        assert.equal((await b.get(other.id))?.id, other.id)
      })
      // read again each time: nothing of another partition stays in memory
      assert.equal(calls.opened.filter((f) => f.startsWith('p0/')).length, 3 * theirs.length + 1, `read ${read}`)
    }
    assert.ok((await tree(dir)).includes(junk))
  }))

test('a lease call aborted after its claim gives the items back at once', () =>
  withDir(async ({ open }) => {
    for (const extra of [{}, { exclusive: true }]) {
      const store = await open(extra)
      const domain = `abort-${Object.keys(extra).length}.example`
      await store.enqueue(request({ rcpts: [`a@${domain}`, `b@${domain}`] }))
      await assert.rejects(store.lease(remote(domain), 5, 3_600_000, abortedAfterClaim()), { name: 'AbortError' })
      assert.equal((await store.lease(remote(domain), 5, 60_000)).length, 1)
      await store.close()
    }
  }))

test('list: a cursor the store did not make is a RangeError', () =>
  withDir(async ({ open }) => {
    const store = await open()
    await assert.rejects(store.list({}, { limit: 10, cursor: 'not-a-cursor' }), RangeError)
  }))

test('a watching store does not re-read the files it wrote or removed itself, exclusive or not', () =>
  withDir(async ({ dir, open }) => {
    const stat = fs.stat
    let reads = 0
    fs.stat = ((p: Parameters<typeof stat>[0], ...rest: unknown[]) => {
      if (String(p).startsWith(dir)) reads++
      return (stat as (...a: unknown[]) => unknown)(p, ...rest)
    }) as typeof stat
    try {
      for (const exclusive of [true, false]) {
        const store = await open({ exclusive, watch: true })
        reads = 0
        const domain = `own-${exclusive}.example`
        for (let i = 0; i < 10; i++) await store.enqueue(request({ rcpts: [`a${i}@${domain}`], body: 'b' }))
        const leases = await store.lease(remote(domain), 10, 60_000)
        for (const l of leases) await store.complete(l, l.item.rcpts.map(delivered))
        await sleep(100)
        assert.equal(reads, 0, `exclusive=${exclusive}`)
        await store.close()
      }
    } finally {
      fs.stat = stat
    }
  }))

test('exclusive store handles small, empty, and large (>64 KiB) bodies and closes directory fsync handle cleanly', () =>
  withDir(async ({ dir, open }) => {
    const store = await open({ exclusive: true, fsync: true, watch: false })
    const large = 'A'.repeat(70 * 1024)
    const [smallItem] = await store.enqueue(request({ rcpts: ['a@x.example'], body: 'small body' }))
    const [emptyItem] = await store.enqueue(request({ rcpts: ['b@x.example'], body: '' }))
    const [largeItem] = await store.enqueue(request({ rcpts: ['c@x.example'], body: large }))
    assert.equal(await readBody(await store.body((smallItem as QueueItem).id)), 'small body')
    assert.equal(await readBody(await store.body((emptyItem as QueueItem).id)), '')
    assert.equal(await readBody(await store.body((largeItem as QueueItem).id)), large)
    // Short read when file is truncated after indexing terminates cleanly without looping
    const smallFile = (await files(dir)).find((f) => f.includes((smallItem as QueueItem).id)) as string
    const st = await fs.stat(path.join(dir, smallFile))
    await fs.truncate(path.join(dir, smallFile), st.size - 5)
    assert.equal(await readBody(await store.body((smallItem as QueueItem).id)), 'small')
    const leases = await store.lease(remote('x.example'), 10, 60_000)
    assert.equal(leases.length, 3)
    for (const l of leases) await store.complete(l, l.item.rcpts.map(delivered))
    assert.equal((await store.stats()).items, 0)
    // Also exercise fsync=false without onAttemptEnd
    const noSync = createFsQueueStore({ dir, exclusive: true, fsync: false, watch: false })
    try {
      await noSync.enqueue(request({ rcpts: ['d@x.example'], body: 'fast' }))
      const [lease] = await noSync.lease(remote('x.example'), 1, 60_000)
      await noSync.complete(lease as never, (lease?.item.rcpts ?? []).map(delivered))
    } finally {
      await noSync.close()
    }
  }))
