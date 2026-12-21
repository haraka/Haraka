import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import { createLogger, type KeyValueStore, type LogRecord } from 'haraka/core'
import {
  createMaintenance,
  type GcOutcome,
  type MaintenanceOptions,
  type MaintenanceStatus,
  needsAttention,
  type SweepOutcome,
  sweepFiles,
} from '../src/store-maintenance.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

function setup(extra: Partial<MaintenanceOptions> = {}, shared?: KeyValueStore) {
  const clock = { t: 1_000_000_000 }
  const kv = shared ?? createMemoryKv({ now: () => clock.t, monotonic: () => clock.t })
  const records: LogRecord[] = []
  const calls = { gc: 0, dry: 0, sweep: 0 }
  const results = {
    gc: (): GcOutcome | Promise<GcOutcome> => ({ removed: 3, bytes: 38 }),
    sweep: (): SweepOutcome => ({ accounts: 2, purged: 4, freedBytes: 9, errors: [] }),
  }
  const node = (schedule = true) =>
    createMaintenance({
      log: createLogger({ sinks: [{ format: 'json', write: (r) => void records.push(r) }] }, { scope: 'admin' }),
      kv: () => kv,
      now: () => clock.t,
      schedule,
      gc: {
        intervalMs: DAY,
        async run(dry) {
          calls[dry ? 'dry' : 'gc']++
          return results.gc()
        },
      },
      sweep: {
        intervalMs: HOUR,
        async run() {
          calls.sweep++
          return results.sweep()
        },
      },
      ...extra,
    })
  return { clock, records, calls, results, node, text: () => records.map((r) => r.msg).join('\n') }
}

describe('store maintenance', () => {
  it('reports both jobs as never run before the first tick', async () => {
    const s = setup()
    assert.deepEqual(await s.node().status(), {
      gc: { lastRunAt: null, lastOkAt: null, lastError: null, intervalMs: DAY },
      sweep: { lastRunAt: null, lastOkAt: null, lastError: null, intervalMs: HOUR },
    })
  })

  it('runs each job when it is due and not before its interval has passed', async () => {
    const s = setup()
    const node = s.node()
    const first = s.clock.t
    await node.tick()
    assert.deepEqual([s.calls.gc, s.calls.sweep], [1, 1])
    assert.deepEqual((await node.status()).gc, { lastRunAt: first, lastOkAt: first, lastError: null, intervalMs: DAY })
    s.clock.t += HOUR - 1
    await node.tick()
    assert.deepEqual([s.calls.gc, s.calls.sweep], [1, 1])
    s.clock.t += 1
    await node.tick()
    assert.deepEqual([s.calls.gc, s.calls.sweep], [1, 2], 'the sweep is hourly, the GC daily')
    s.clock.t += DAY
    await node.tick()
    assert.deepEqual([s.calls.gc, s.calls.sweep], [2, 3])
    assert.match(s.text(), /store gc: removed 3 blobs \(38 bytes\)/)
    assert.match(s.text(), /files sweep: purged 4 rows \(9 bytes\) in 2 accounts/)
  })

  it('runs once per install when two nodes tick together', async () => {
    const s = setup()
    await Promise.all([s.node().tick(), s.node().tick()])
    assert.deepEqual([s.calls.gc, s.calls.sweep], [1, 1])
    s.clock.t += HOUR
    await Promise.all([s.node().tick(), s.node().tick()])
    assert.deepEqual([s.calls.gc, s.calls.sweep], [1, 2])
  })

  it('another process reads the status the scheduling process saved', async () => {
    const s = setup()
    await s.node().tick()
    const status = await s.node(false).status()
    assert.equal(status.gc.lastOkAt, s.clock.t)
  })

  it('a process that does not schedule runs nothing', async () => {
    const s = setup()
    const node = s.node(false)
    await node.tick()
    node.start()
    await node.stop()
    assert.deepEqual(s.calls, { gc: 0, dry: 0, sweep: 0 })
  })

  it('leaves a job off when its interval is 0 or the files are not offered', async () => {
    const s = setup({ gc: { intervalMs: 0, run: async () => ({ removed: 1, bytes: 1 }) }, sweep: null })
    const node = s.node()
    await node.tick()
    assert.deepEqual(await node.status(), {
      gc: { lastRunAt: null, lastOkAt: null, lastError: null, intervalMs: 0 },
      sweep: { lastRunAt: null, lastOkAt: null, lastError: null, intervalMs: 0 },
    })
  })

  it('records a failed run, keeps the last success, and retries after the interval', async () => {
    const s = setup()
    const node = s.node()
    const ok = s.clock.t
    await node.tick()
    s.results.gc = () => {
      throw new Error('store process away')
    }
    s.clock.t += DAY
    await node.tick()
    const failed = (await node.status()).gc
    assert.deepEqual(failed, { lastRunAt: s.clock.t, lastOkAt: ok, lastError: 'store process away', intervalMs: DAY })
    assert.match(s.text(), /store gc failed: store process away/)
    s.clock.t += DAY - 1
    await node.tick()
    assert.equal(s.calls.gc, 2)
    s.results.gc = () => ({ removed: 0, bytes: 0 })
    s.clock.t += 1
    await node.tick()
    assert.deepEqual((await node.status()).gc.lastError, null)
  })

  it('a sweep that fails for some accounts is an error that names them, and the rest is logged', async () => {
    const s = setup()
    s.results.sweep = () => ({ accounts: 5, purged: 1, freedBytes: 2, errors: ['a: busy', 'b: busy', 'c: x', 'd: y'] })
    const node = s.node()
    await node.tick()
    assert.equal((await node.status()).sweep.lastError, 'a: busy; b: busy; c: x (+1)')
    assert.equal((await node.status()).sweep.lastOkAt, null)
    assert.match(s.text(), /4 accounts failed: a: busy; b: busy; c: x; d: y/)
  })

  it('without a shared kv a process keeps its own record', async () => {
    const s = setup({ kv: () => undefined })
    const node = s.node()
    await node.tick()
    await node.tick()
    assert.equal(s.calls.gc, 1)
    assert.equal((await node.status()).gc.lastOkAt, s.clock.t)
  })

  it('still runs when the status cannot be saved', async () => {
    const broken = createMemoryKv()
    broken.set = async () => {
      throw new Error('kv away')
    }
    const s = setup({}, broken)
    await s.node().tick()
    assert.equal(s.calls.gc, 1)
    assert.match(s.text(), /store gc: its status was not saved: kv away/)
  })

  it('a manual GC records like a scheduled one; a dry run records nothing; a second one at once is refused', async () => {
    const s = setup()
    const node = s.node()
    assert.deepEqual(await node.gc(true), { removed: 3, bytes: 38 })
    assert.equal((await node.status()).gc.lastRunAt, null)
    let release: () => void = () => {}
    s.results.gc = () => new Promise<GcOutcome>((resolve) => (release = () => resolve({ removed: 1, bytes: 2 })))
    const first = node.gc(false)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(await node.gc(false), null)
    release()
    assert.deepEqual(await first, { removed: 1, bytes: 2 })
    assert.equal((await node.status()).gc.lastOkAt, s.clock.t)
    s.clock.t += 1
    await node.tick()
    assert.equal(s.calls.gc, 1, 'the scheduled run counts the manual one')
  })

  it('the timer ticks until stopped', async () => {
    const s = setup({ tickMs: 5 })
    const node = s.node()
    node.start()
    node.start()
    for (let i = 0; i < 200 && s.calls.gc === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5))
    await node.stop()
    assert.equal(s.calls.gc, 1)
  })
})

describe('sweepFiles', () => {
  it('sweeps every account, adds up what they freed, and names the accounts that failed', async () => {
    const files = {
      async *accounts() {
        yield ['a', 'b'] as never[]
        yield ['c'] as never[]
      },
      async sweep(account: string) {
        if (account === 'b') throw new Error('store process away')
        return { purged: 2, freedBytes: 10 }
      },
    }
    assert.deepEqual(await sweepFiles(files), {
      accounts: 3,
      purged: 4,
      freedBytes: 20,
      errors: ['b: store process away'],
    })
  })
})

describe('needsAttention', () => {
  const job = (over: Partial<MaintenanceStatus['gc']> = {}) => ({
    lastRunAt: 100,
    lastOkAt: 100,
    lastError: null,
    intervalMs: 10,
    ...over,
  })
  const status = (gc = job(), sweep = job()): MaintenanceStatus => ({ gc, sweep })

  it('is false for jobs that ran well, never ran, or are off', () => {
    assert.equal(needsAttention(status(), 125), false)
    const never = job({ lastRunAt: null, lastOkAt: null })
    assert.equal(needsAttention(status(never, never), 10_000), false)
    const off = job({ intervalMs: 0, lastError: 'x' })
    assert.equal(needsAttention(status(off, off), 10_000), false)
  })

  it('is true when a run failed or no run has succeeded within three intervals', () => {
    assert.equal(needsAttention(status(job({ lastError: 'x' })), 101), true)
    assert.equal(needsAttention(status(job(), job({ lastOkAt: null })), 101), true)
    assert.equal(needsAttention(status(), 131), true)
    assert.equal(needsAttention(status(), 130), false)
  })
})
