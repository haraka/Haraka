import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRespParser } from '#redis'
import { systemClock } from '../../src/ban/clock.ts'
import { createMemoryKv } from '../../src/ban/memory-kv.ts'
import { fakeClock } from './support.ts'

test('get, set, delete', async () => {
  const kv = createMemoryKv(fakeClock())
  assert.equal(await kv.get('a'), null)
  await kv.set('a', 'one')
  assert.equal(await kv.get('a'), 'one')
  assert.equal(await kv.delete('a'), true)
  assert.equal(await kv.delete('a'), false)
  assert.equal(await kv.get('a'), null)
  kv.close()
})

test('a TTL expires on the clock; a plain set clears it', async () => {
  const clock = fakeClock()
  const kv = createMemoryKv(clock)
  await kv.set('a', 'x', 10)
  await kv.set('b', 'x', 10)
  await kv.set('b', 'y')
  clock.advance(9_999)
  assert.equal(await kv.get('a'), 'x')
  clock.advance(1)
  assert.equal(await kv.get('a'), null)
  assert.equal(await kv.delete('a'), false)
  assert.equal(await kv.get('b'), 'y')
  kv.close()
})

test('incr: counts, sets the TTL only on a new key, fails on a non-integer', async () => {
  const clock = fakeClock()
  const kv = createMemoryKv(clock)
  assert.equal(await kv.incr('n'), 1)
  assert.equal(await kv.incr('n', 5), 6)
  assert.equal(await kv.incr('t', 1, 60), 1)
  clock.advance(59_000)
  assert.equal(await kv.incr('t', 1, 60), 2)
  clock.advance(1_000)
  assert.equal(await kv.incr('t', 1, 60), 1)
  await kv.set('s', 'text')
  await assert.rejects(kv.incr('s'), { code: 'KV_COMMAND' })
  kv.close()
})

test('an aborted signal rejects every method', async () => {
  const kv = createMemoryKv(fakeClock())
  const signal = AbortSignal.abort(new Error('gone'))
  await assert.rejects(kv.get('a', signal), /gone/)
  await assert.rejects(kv.set('a', 'x', undefined, signal), /gone/)
  await assert.rejects(kv.incr('a', 1, undefined, signal), /gone/)
  await assert.rejects(kv.delete('a', signal), /gone/)
  kv.close()
})

test('the sweep removes expired keys; live ones stay', async () => {
  const clock = fakeClock()
  const kv = createMemoryKv(clock, 5)
  await kv.set('old', 'x', 1)
  await kv.set('new', 'x', 100)
  clock.advance(2_000)
  await sleep(20)
  assert.equal(await kv.get('new'), 'x')
  assert.equal(await kv.get('old'), null)
  kv.close()
})

test('the default clock is the system clock', async () => {
  assert.ok(Math.abs(systemClock.now() - Date.now()) < 1000)
  assert.ok(systemClock.monotonic() > 0)
  const kv = createMemoryKv()
  await kv.set('a', 'x', 60)
  assert.equal(await kv.get('a'), 'x')
  kv.close()
})

test('evicts oldest keys when maxEntries is reached (bounds memory under IP floods)', async () => {
  const clock = fakeClock()
  const kv = createMemoryKv(clock, 60_000, 3)
  await kv.set('k1', '1', 60)
  await kv.set('k2', '2', 60)
  await kv.set('k3', '3', 60)
  await kv.set('k4', '4', 60)
  assert.equal(await kv.get('k1'), null)
  assert.equal(await kv.get('k2'), '2')
  assert.equal(await kv.get('k4'), '4')
  await kv.incr('k5', 1, 60)
  assert.equal(await kv.get('k2'), null)
  assert.equal(await kv.get('k5'), '1')
  kv.close()
})

describe('kept keys', () => {
  test('are never evicted: a flood of counters evicts only counters', async () => {
    const clock = fakeClock()
    const kv = createMemoryKv(clock, 60_000, 3)
    await kv.set('ban', 'x', { ttl: 60, keep: true })
    await kv.incr('generation', 1, { keep: true })
    for (let i = 0; i < 10; i++) await kv.incr(`fail:${i}`, 1, 60)
    assert.equal(await kv.get('ban'), 'x')
    assert.equal(await kv.get('generation'), '1')
    assert.equal(await kv.get('fail:6'), null)
    assert.equal(await kv.get('fail:7'), '1')
    assert.equal(await kv.incr('generation', 1), 2)
    kv.close()
  })

  test('expire at their TTL', async () => {
    const clock = fakeClock()
    const kv = createMemoryKv(clock, 60_000, 3)
    await kv.set('ban', 'x', { ttl: 60, keep: true })
    clock.advance(59_999)
    assert.equal(await kv.get('ban'), 'x')
    clock.advance(1)
    assert.equal(await kv.get('ban'), null)
    kv.close()
  })

  test('past maxKept a new one is refused with KV_FULL; updates, deletes and expiry still work', async () => {
    const clock = fakeClock()
    const kv = createMemoryKv(clock, 60_000, 10, 2)
    await kv.set('a', '1', { ttl: 10, keep: true })
    await kv.set('b', '1', { keep: true })
    await assert.rejects(kv.set('c', '1', { keep: true }), { code: 'KV_FULL' })
    await assert.rejects(kv.incr('c', 1, { keep: true }), { code: 'KV_FULL' })
    await kv.set('c', 'counter', 10)
    await kv.set('b', '2', { keep: true })
    assert.equal(await kv.get('b'), '2')
    assert.equal(await kv.delete('b'), true)
    await kv.set('c', '1', { keep: true })
    clock.advance(10_000)
    await kv.incr('d', 1, { ttl: 5, keep: true })
    assert.deepEqual([await kv.get('a'), await kv.get('c'), await kv.get('d')], [null, '1', '1'])
    kv.close()
  })

  test('a plain write to a kept key makes it evictable', async () => {
    const kv = createMemoryKv(fakeClock(), 60_000, 2)
    await kv.set('a', '1', { keep: true })
    await kv.set('a', '2')
    await kv.set('b', '1')
    await kv.set('c', '1')
    assert.equal(await kv.get('a'), null)
    kv.close()
  })
})

test('evicting past maxEntries costs the same per write however large the bound', async () => {
  const flood = async (maxEntries: number) => {
    const kv = createMemoryKv(fakeClock(), 60_000, maxEntries)
    const n = 4 * maxEntries + 100_000
    const started = performance.now()
    for (let i = 0; i < n; i++) await kv.incr(`k${i}`, 1, 60)
    const ms = performance.now() - started
    assert.equal(await kv.get(`k${n - maxEntries}`), '1')
    assert.equal(await kv.get(`k${n - maxEntries - 1}`), null)
    kv.close()
    return ms / n
  }
  const fastest = async (maxEntries: number) => Math.min(await flood(maxEntries), await flood(maxEntries))
  const ratio = (await fastest(64_000)) / (await fastest(1000))
  assert.ok(ratio < 8, `a 64× larger bound made each write ${ratio.toFixed(1)}× as slow`)
})

test('eviction follows the latest write of a key, however often it was rewritten or deleted', async () => {
  const kv = createMemoryKv(fakeClock(), 60_000, 3)
  for (let i = 0; i < 10; i++) await kv.set('a', String(i))
  await kv.set('b', 'b')
  await kv.set('gone', 'x')
  await kv.delete('gone')
  await kv.set('a', 'last')
  await kv.set('c', 'c')
  await kv.set('d', 'd')
  assert.deepEqual(await Promise.all(['a', 'b', 'c', 'd'].map((k) => kv.get(k))), ['last', null, 'c', 'd'])
  kv.close()
})

test('RESP parser rejects oversized frames to bound memory', () => {
  const parse = createRespParser()
  assert.throws(() => parse(Buffer.from(`$${64 * 1024 * 1024}\r\n`)), /too large|limit/i)
  assert.throws(() => parse(Buffer.alloc(17 * 1024 * 1024, 0x41)), /too large|limit/i)
})
