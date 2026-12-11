import assert from 'node:assert/strict'
import { test } from 'node:test'
import { afterGroup, compareKeys, groupCursor, summarize } from '../../src/queue/index.ts'

test('summary cursors: a round trip, and anything else is a RangeError', () => {
  assert.deepEqual(afterGroup(groupCursor(null)), { key: null })
  assert.deepEqual(afterGroup(groupCursor('t1')), { key: 't1' })
  assert.equal(afterGroup(undefined), null)
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  for (const bad of ['%%%', b64({ key: 'x' }), b64([1]), b64(['a', 'b']), b64([])])
    assert.throws(() => afterGroup(bad), RangeError, bad)
})

test('keys order null first, then by code unit', () => {
  assert.deepEqual(['b', null, 'a', 'B'].sort(compareKeys), [null, 'B', 'a', 'b'])
  assert.equal(compareKeys(null, null), 0)
})

test('summarize counts each state and pages after the last key', () => {
  const rows = [
    { key: 'a', state: 'deferred' as const, queuedAt: 5, next: 50, rcpts: [] },
    { key: 'a', state: 'deferred' as const, queuedAt: 3, next: 40, rcpts: [] },
    { key: null, state: 'quarantined' as const, queuedAt: 9, next: 0, rcpts: [] },
    { key: 'b', state: 'leased' as const, queuedAt: 1, next: 0, rcpts: [] },
  ]
  const first = summarize(rows, { limit: 2 })
  assert.deepEqual(first.groups, [
    { key: null, ready: 0, deferred: 0, leased: 0, quarantined: 1, oldest: 9, nextAttempt: null },
    { key: 'a', ready: 0, deferred: 2, leased: 0, quarantined: 0, oldest: 3, nextAttempt: 40 },
  ])
  const rest = summarize(rows, { limit: 2, cursor: first.cursor as string })
  assert.deepEqual(
    rest.groups.map((g) => g.key),
    ['b'],
  )
  assert.equal(rest.cursor, null)
})
