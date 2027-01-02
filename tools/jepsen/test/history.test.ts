import assert from 'node:assert/strict'
import { test } from 'node:test'
import { History } from '../history.ts'

test('a completion points at its invoke and keeps process and f', () => {
  let t = 0
  const h = new History(() => ++t)
  const i = h.invoke('w1', 'send', { id: 'a' })
  const done = h.complete(i, 'info', { id: 'a' }, 'connection reset')
  assert.deepEqual(
    [done.invoke, done.process, done.f, done.type, done.error],
    [i, 'w1', 'send', 'info', 'connection reset'],
  )
  assert.deepEqual(
    h.ops.map((o) => o.index),
    [0, 1],
  )
  assert.deepEqual(
    h.ops.map((o) => o.time),
    [1, 2],
  )
})

test('an event is an invoke and an ok', () => {
  const h = new History()
  const op = h.event('nemesis', 'kill9', { pid: 7 })
  assert.equal(op.type, 'ok')
  assert.deepEqual(
    h.ops.map((o) => o.type),
    ['invoke', 'ok'],
  )
})

test('jsonl round-trips, and an empty history is an empty file', () => {
  const h = new History()
  h.complete(h.invoke('w2', 'send', { id: 'b' }), 'ok', { id: 'b' })
  assert.deepEqual(History.parse(h.toJsonl()), h.ops)
  assert.equal(new History().toJsonl(), '')
  assert.deepEqual(History.parse(''), [])
})

test('the default clock starts at zero and only moves forward', () => {
  const h = new History()
  const a = h.event('nemesis', 'x')
  const b = h.event('nemesis', 'y')
  assert.ok(a.time >= 0 && b.time >= a.time)
})
