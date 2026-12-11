import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hintQueue, isQueueHint, QUEUE_HINT, type QueueHintMessage } from '../../src/queue/index.ts'

test('hintQueue: a supervised worker sends the hint to the supervisor; one process wakes its own store', async () => {
  const woke: unknown[] = []
  const sent: QueueHintMessage[] = []
  const store = { hint: async (t: number | string) => void woke.push(t) }
  await hintQueue(store, 7, { env: { HARAKA_WORKER: '1' }, send: (m) => sent.push(m) })
  assert.deepEqual(sent, [{ type: QUEUE_HINT, target: 7 }])
  assert.deepEqual(woke, [])
  await hintQueue(store, '*', { env: {}, send: (m) => sent.push(m) })
  assert.deepEqual(woke, ['*'])
  await hintQueue({}, 'remote|x.example|smtp|', { env: {} })
  // a worker without an IPC channel (run by hand with HARAKA_WORKER set) wakes its own store
  await hintQueue(store, 3, { env: { HARAKA_WORKER: '1' }, send: undefined })
  assert.deepEqual(woke, ['*', 3])
  assert.equal(sent.length, 1)
})

test('isQueueHint accepts a hint message and nothing else', () => {
  assert.equal(isQueueHint({ type: QUEUE_HINT, target: 1 }), true)
  assert.equal(isQueueHint({ type: QUEUE_HINT, target: 'k' }), true)
  assert.equal(isQueueHint({ type: QUEUE_HINT, target: {} }), false)
  assert.equal(isQueueHint({ type: 'other', target: 1 }), false)
  assert.equal(isQueueHint(null), false)
  assert.equal(isQueueHint('x'), false)
})
