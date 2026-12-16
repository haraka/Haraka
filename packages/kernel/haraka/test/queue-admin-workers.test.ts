import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createLogger, HarakaError, textSink } from '#core'
import { waitFor } from '@haraka/testing'
import { remote, request } from '../../../../conformance/server/queue/kit.ts'
import { createFsQueueStore, partitionOf, type QueueItem } from '../src/queue/index.ts'
import {
  createQueueAdminBridge,
  type IpcChannel,
  QUEUE_ADMIN,
  QUEUE_ADMIN_REPLY,
  type QueueAdminMessage,
  supervise,
} from '../src/supervisor.ts'

const QUEUE = new URL('../src/queue/index.ts', import.meta.url).href
const SUP = new URL('../src/supervisor.ts', import.meta.url).href

function fakeChannel() {
  const listeners = new Set<(m: unknown) => void>()
  const sent: unknown[] = []
  const channel: IpcChannel = {
    send: (m) => void sent.push(m),
    on: (_ev, fn) => void listeners.add(fn),
    off: (_ev, fn) => void listeners.delete(fn),
  }
  const emit = (m: unknown) => {
    for (const fn of [...listeners]) fn(m)
  }
  return { channel, sent, emit, listeners }
}

const tick = () => new Promise((r) => setImmediate(r))

describe('queue admin changes across partitioned workers', () => {
  const dirs: string[] = []
  after(async () => {
    for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
  })
  const tmp = async () => {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-admin-'))
    dirs.push(d)
    return d
  }

  it('the worker bridge applies requests, matches replies by id, times out and fails what is pending on close', async () => {
    const { channel, sent, emit, listeners } = fakeChannel()
    const apply = async (op: string, args: readonly unknown[]) => {
      if (op === 'remove') return args[0] === 'x'
      if (op === 'quarantine') throw new HarakaError('QUEUE_NOT_FOUND', 'queue item y not found')
      throw new Error('disk gone')
    }
    const bridge = createQueueAdminBridge(apply, 3, channel, 50)
    emit('ignored')
    emit({ type: QUEUE_ADMIN, id: 'a1', partition: 1, count: 3, op: 'remove', args: ['x'] })
    emit({ type: QUEUE_ADMIN, id: 'a2', partition: 1, count: 3, op: 'quarantine', args: ['y', 'r'] })
    emit({ type: QUEUE_ADMIN, id: 'a3', partition: 1, count: 3, op: 'retryNow', args: [{}] })
    await tick()
    assert.deepEqual(sent.splice(0), [
      { type: QUEUE_ADMIN_REPLY, id: 'a1', result: true },
      {
        type: QUEUE_ADMIN_REPLY,
        id: 'a2',
        error: { code: 'QUEUE_NOT_FOUND', message: 'queue item y not found', temporary: false },
      },
      { type: QUEUE_ADMIN_REPLY, id: 'a3', error: { code: 'QUEUE_IO', message: 'disk gone', temporary: false } },
    ])

    const asked = bridge.ask(2, 'rebind', [{ domain: 'x.example' }, 'bulk'])
    const msg = sent.pop() as QueueAdminMessage
    assert.deepEqual(
      { ...msg, id: '' },
      {
        type: QUEUE_ADMIN,
        id: '',
        partition: 2,
        count: 3,
        op: 'rebind',
        args: [{ domain: 'x.example' }, 'bulk'],
      },
    )
    emit({ type: QUEUE_ADMIN_REPLY, id: 'other', result: 9 })
    emit({ type: QUEUE_ADMIN_REPLY, id: msg.id, result: 4 })
    assert.equal(await asked, 4)

    const refused = bridge.ask(2, 'remove', ['z'])
    const id = (sent.pop() as QueueAdminMessage).id
    emit({ type: QUEUE_ADMIN_REPLY, id, error: { code: 'QUEUE_NOT_FOUND', message: 'nope', temporary: false } })
    await assert.rejects(refused, (err: HarakaError) => err.code === 'QUEUE_NOT_FOUND' && err.message === 'nope')

    await assert.rejects(bridge.ask(1, 'remove', ['z']), {
      code: 'QUEUE_IO',
      message: 'queue partition 1: owner not responding',
    })
    const cut = bridge.ask(0, 'remove', ['z'])
    bridge.close()
    await assert.rejects(cut, { message: 'queue partition 0: owner not responding' })
    assert.equal(listeners.size, 0)
  })

  it('the supervisor relays to the owner, and fails at once for a worker that is not running or another count', async () => {
    const dir = await tmp()
    const worker = path.join(dir, 'worker.mjs')
    // worker 1 asks on SIGHUP; worker 2 answers, hangs on 'hang' and exits on 'exit'
    await fs.writeFile(
      worker,
      `
      import fs from 'node:fs'
      import { createQueueAdminBridge, WORKER_READY } from ${JSON.stringify(SUP)}
      const n = process.env.HARAKA_WORKER
      const apply = async (op, args) => {
        if (args[0] === 'hang') return new Promise(() => {})
        if (args[0] === 'exit') process.exit(3)
        return { by: n, op, args }
      }
      const bridge = createQueueAdminBridge(apply, 2, undefined, 1000)
      const other = createQueueAdminBridge(apply, 9, undefined, 1000)
      const ask = async (b, p, op, args) => {
        const t0 = performance.now()
        try {
          return { result: await b.ask(p, op, args), ms: performance.now() - t0 }
        } catch (err) {
          return { error: err.message, ms: performance.now() - t0 }
        }
      }
      process.on('SIGHUP', async () => {
        if (n !== '1') return
        const out = {
          relayed: await ask(bridge, 1, 'remove', ['id']),
          beyond: await ask(bridge, 5, 'remove', ['id']),
          count: await ask(other, 1, 'remove', ['id']),
          hang: await ask(bridge, 1, 'remove', ['hang']),
          died: await ask(bridge, 1, 'remove', ['exit']),
          down: await ask(bridge, 1, 'remove', ['id']),
        }
        fs.writeFileSync(${JSON.stringify(path.join(dir, 'out.json.tmp'))}, JSON.stringify(out))
        fs.renameSync(${JSON.stringify(path.join(dir, 'out.json.tmp'))}, ${JSON.stringify(path.join(dir, 'out.json'))})
      })
      process.on('SIGTERM', () => process.exit(0))
      process.send?.(WORKER_READY)
      setInterval(() => {}, 1000)
      `,
    )
    const lines: string[] = []
    const log = createLogger({ sinks: [textSink((l) => void lines.push(l))], level: 'info' }, { scope: 'boot' })
    const s = supervise({
      workers: 2,
      exec: worker,
      args: [],
      drainMs: 1000,
      log,
      mode: 'reuseport',
      restartDelayMs: 60_000,
    })
    try {
      await waitFor(() => lines.filter((l) => /worker \d ready/.test(l)).length === 2, 'two ready workers')
      s.reload()
      const out = JSON.parse(
        await waitFor(() => fs.readFile(path.join(dir, 'out.json'), 'utf8').catch(() => undefined), 'the answers', {
          timeoutMs: 20_000,
        }),
      ) as Record<string, { result?: unknown; error?: string; ms: number }>
      assert.deepEqual(out.relayed?.result, { by: '2', op: 'remove', args: ['id'] })
      for (const k of ['beyond', 'count', 'died', 'down'] as const) assert.ok((out[k]?.ms as number) < 900, k)
      assert.equal(out.beyond?.error, 'queue partition 5: owner not responding')
      assert.equal(out.count?.error, 'queue partition 1: owner not responding')
      assert.equal(out.hang?.error, 'queue partition 1: owner not responding')
      // a timer may fire a fraction of a millisecond before performance.now() reaches its delay
      assert.ok((out.hang?.ms as number) >= 990, `${out.hang?.ms} ms`)
      assert.equal(out.died?.error, 'queue partition 1: owner not responding')
      assert.equal(out.down?.error, 'queue partition 1: owner not responding')
    } finally {
      await s.stop()
    }
  })

  it('an admin change through another worker leaves a lease to its holder: no second delivery, no bounce', async () => {
    const root = await tmp()
    const dir = path.join(root, 'queue')
    const filler = [0, 1].map((index) => createFsQueueStore({ dir, partition: { index, count: 2 }, watch: false }))
    const items: QueueItem[] = []
    const inPartition = (p: number) => items.filter((i) => partitionOf(i.id, 2) === p).length
    while (inPartition(0) < 2 || inPartition(1) < 1 || items.length < 5)
      items.push(
        ...(await (filler[0] as ReturnType<typeof createFsQueueStore>).enqueue(request({ rcpts: ['r@x.example'] }))),
      )
    for (const f of filler) await f.close()
    const theirs = items.filter((i) => partitionOf(i.id, 2) === 1).length
    const file = (name: string) => path.join(root, name)
    const worker = path.join(root, 'worker.mjs')
    // worker 1 holds two leases; worker 2 bounces everything and removes one of them; worker 1 then ends both
    await fs.writeFile(
      worker,
      `
      import fs from 'node:fs'
      import { createFsQueueStore } from ${JSON.stringify(QUEUE)}
      import { createQueueAdminBridge, WORKER_READY } from ${JSON.stringify(SUP)}
      const n = process.env.HARAKA_WORKER
      const file = (name) => ${JSON.stringify(root)} + '/' + name
      // written whole, then renamed: a reader polling for the file never parses half of it
      const put = (name, text) => (fs.writeFileSync(file(name + '.tmp'), text), fs.renameSync(file(name + '.tmp'), file(name)))
      const until = (name) => new Promise((resolve) => {
        const t = setInterval(() => fs.existsSync(file(name)) && (clearInterval(t), resolve()), 20)
      })
      let bridge
      const store = createFsQueueStore({
        dir: ${JSON.stringify(dir)},
        partition: { index: Number(n) - 1, count: 2 },
        admin: (p, op, args) => bridge.ask(p, op, args),
        onAttemptEnd: (item, end) => fs.appendFileSync(file('events'), JSON.stringify([item.id, end.event]) + '\\n'),
      })
      bridge = createQueueAdminBridge((op, args) => store.applyAdmin(op, args), 2)
      await store.opened
      process.on('SIGTERM', async () => {
        bridge.close()
        await store.close()
        process.exit(0)
      })
      process.send?.(WORKER_READY)
      const remote = ${JSON.stringify(remote('x.example'))}
      const delivered = (l) => l.item.rcpts.map((r) => ({ ...r, status: 'delivered' }))
      if (n === '1') {
        const [kept, removed] = await store.lease(remote, 2, 60_000)
        put('leased.json', JSON.stringify([kept.item.id, removed.item.id]))
        await until('w2.json')
        await store.complete(kept, delivered(kept))
        const lost = await store.complete(removed, delivered(removed)).then(() => 'ok', (e) => e.code)
        put('w1.json', JSON.stringify({ lost }))
      } else {
        await until('leased.json')
        const [, removed] = JSON.parse(fs.readFileSync(file('leased.json'), 'utf8'))
        const bounced = await store.bounceMatching({ domain: 'x.example' }, 'operator bounce')
        const gone = await store.remove(removed)
        put('w2.json', JSON.stringify({ bounced, gone }))
      }
      setInterval(() => {}, 1000)
      `,
    )
    const log = createLogger({ sinks: [], level: 'info' }, { scope: 'boot' })
    const s = supervise({ workers: 2, exec: worker, args: [], drainMs: 1000, log, mode: 'reuseport' })
    try {
      const read = async (name: string) =>
        JSON.parse(
          await waitFor(() => fs.readFile(file(name), 'utf8').catch(() => undefined), name, { timeoutMs: 20_000 }),
        )
      const [kept, removed] = (await read('leased.json')) as [string, string]
      // worker 1's other items are bounced by worker 1 on worker 2's request; its two leased ones are left alone
      assert.deepEqual(await read('w2.json'), { bounced: items.length - 2, gone: 'pending' })
      // the removal waits for worker 1's attempt, which records its outcome before the item goes
      assert.deepEqual(await read('w1.json'), { lost: 'ok' })
      const events = (await fs.readFile(file('events'), 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as [string, string])
      assert.deepEqual(
        events.filter(([id]) => id === kept).map(([, e]) => e),
        ['delivered'],
      )
      assert.deepEqual(
        events.filter(([id]) => id === removed).map(([, e]) => e),
        ['delivered'],
      )
      assert.ok(theirs > 0)
      assert.equal(
        (await fs.readdir(dir, { recursive: true })).some((f) => f.includes(removed)),
        false,
      )
    } finally {
      await s.stop()
    }
  })
})
