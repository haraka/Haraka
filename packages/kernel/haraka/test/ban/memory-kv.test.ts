import assert from 'node:assert/strict'
import { test } from 'node:test'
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

test('RESP parser rejects oversized frames to bound memory', () => {
  const parse = createRespParser()
  assert.throws(() => parse(Buffer.from(`$${64 * 1024 * 1024}\r\n`)), /too large|limit/i)
  assert.throws(() => parse(Buffer.alloc(17 * 1024 * 1024, 0x41)), /too large|limit/i)
})
