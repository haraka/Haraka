import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createMemoryArchive, createRetentionState, createScheduler, type RunReport } from '@haraka/retention'

const HOUR = 3_600_000

function world() {
  let clock = Date.UTC(2026, 0, 1)
  const state = createRetentionState(createMemoryArchive())
  const ran: string[] = []
  const errors: unknown[] = []
  const scheduler = (owner: string, run?: (signal: AbortSignal) => Promise<void>) =>
    createScheduler({
      state,
      owner,
      intervalMs: 24 * HOUR,
      tickMs: HOUR,
      leaseMs: 30,
      settleMs: 0,
      now: () => clock,
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
      run:
        run ??
        (async () => {
          ran.push(owner)
          await state.putRun({ id: owner, startedAt: clock } as RunReport)
        }),
      onError: (err) => void errors.push(err),
    })
  const advance = (ms: number) => {
    clock += ms
  }
  return { state, ran, errors, scheduler, advance }
}

describe('retention scheduler', () => {
  it('one of two racing nodes runs; nothing runs until the interval passed', async () => {
    const w = world()
    const [a, b] = [w.scheduler('a'), w.scheduler('b')]
    await Promise.all([a.tick(), b.tick()])
    assert.deepEqual(w.ran, ['b'], 'the last writer of the lease runs')
    assert.equal(await w.state.lease(), null, 'the runner drops its lease')
    w.advance(23 * HOUR)
    await Promise.all([a.tick(), b.tick()])
    assert.equal(w.ran.length, 1)
    w.advance(HOUR)
    await a.tick()
    assert.deepEqual(w.ran, ['b', 'a'])
    assert.deepEqual(w.errors, [])
  })

  it('a dry run does not put off the next real run', async () => {
    const w = world()
    const s = w.scheduler('a')
    await s.tick()
    w.advance(23 * HOUR)
    await w.state.putRun({ id: 'dry', startedAt: Date.UTC(2026, 0, 1) + 23 * HOUR, dryRun: true } as RunReport)
    w.advance(HOUR)
    await s.tick()
    assert.deepEqual(w.ran, ['a', 'a'])
  })

  it("waits for another node's live lease, takes over an expired one", async () => {
    const w = world()
    await w.state.putLease({ owner: 'gone', until: Date.UTC(2026, 0, 1) + 10 })
    const a = w.scheduler('a')
    await a.tick()
    assert.deepEqual(w.ran, [])
    w.advance(11)
    await a.tick()
    assert.deepEqual(w.ran, ['a'])
  })

  it('renews its lease during a long run, reports a failed run and keeps the lease of another owner', async () => {
    const w = world()
    let renewed = 0
    const slow = w.scheduler('a', async () => {
      const first = (await w.state.lease())?.until
      w.advance(5)
      await new Promise((resolve) => setTimeout(resolve, 60))
      renewed = ((await w.state.lease())?.until ?? 0) - (first ?? 0)
      throw new Error('boom')
    })
    await slow.tick()
    assert.ok(renewed > 0, 'the lease was written again')
    assert.match(String(w.errors[0]), /boom/)
    assert.equal(await w.state.lease(), null)

    const stolen = w.scheduler('b', async () => {
      await w.state.putLease({ owner: 'c', until: Number.MAX_SAFE_INTEGER })
    })
    await stolen.tick()
    assert.equal((await w.state.lease())?.owner, 'c')
  })

  it('start checks at once and stop waits for the run, aborting it', async () => {
    const w = world()
    let aborted = false
    let begin = () => {}
    const started = new Promise<void>((resolve) => {
      begin = resolve
    })
    const s = w.scheduler('a', async (signal) => {
      begin()
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
      aborted = signal.aborted
    })
    const first = s.start()
    assert.equal(s.tick(), first, 'a tick during a run joins it')
    await started
    await s.stop()
    assert.equal(aborted, true)
  })

  it('stop before the run starts skips the run and drops the lease', async () => {
    const w = world()
    const s = w.scheduler('a')
    const first = s.start()
    await s.stop()
    await first
    assert.deepEqual(w.ran, [])
    assert.equal(await w.state.lease(), null)
    assert.deepEqual(w.errors, [])
  })
})
