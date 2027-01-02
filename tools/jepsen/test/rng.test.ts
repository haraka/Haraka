import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Rng } from '../rng.ts'

const draw = (r: Rng, n: number) => Array.from({ length: n }, () => r.next())

test('one seed gives one sequence, another seed another', () => {
  assert.deepEqual(draw(new Rng(1), 20), draw(new Rng(1), 20))
  assert.notDeepEqual(draw(new Rng(1), 20), draw(new Rng(2), 20))
})

test('next stays in [0, 1) and covers the range', () => {
  const xs = draw(new Rng(7), 5000)
  assert.ok(xs.every((x) => x >= 0 && x < 1))
  assert.ok(Math.min(...xs) < 0.01 && Math.max(...xs) > 0.99)
})

test('int is in [lo, hi) and reaches both ends', () => {
  const r = new Rng(3)
  const xs = Array.from({ length: 2000 }, () => r.int(5, 9))
  assert.deepEqual([...new Set(xs)].sort(), [5, 6, 7, 8])
})

test('chance and pick follow the draw', () => {
  const r = new Rng(4)
  const hits = Array.from({ length: 4000 }, () => r.chance(0.25)).filter(Boolean).length
  assert.ok(hits > 850 && hits < 1150, `${hits}`)
  assert.deepEqual(new Set(Array.from({ length: 200 }, () => r.pick(['a', 'b', 'c']))), new Set(['a', 'b', 'c']))
})

test('a fork depends on the seed and label, not on draws made before it', () => {
  const a = new Rng(9)
  const b = new Rng(9)
  draw(b, 100)
  assert.deepEqual(draw(a.fork('w1'), 10), draw(b.fork('w1'), 10))
  assert.notDeepEqual(draw(a.fork('w1'), 10), draw(a.fork('w2'), 10))
  assert.notDeepEqual(draw(new Rng(10).fork('w1'), 10), draw(a.fork('w1'), 10))
})

test('bytes is reproducible', () => {
  assert.deepEqual(new Rng(5).bytes(64), new Rng(5).bytes(64))
  assert.equal(new Rng(5).bytes(64).length, 64)
})
