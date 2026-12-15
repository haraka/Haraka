import assert from 'node:assert/strict'
import { test } from 'node:test'
import { waitFor } from '@haraka/testing'
import { ClusterShapingBackend, type ShapingStore } from '../../src/shaping-cluster/index.ts'

test('a poll waits for the one before it while the store is slow', async () => {
  let polls = 0
  let answer: (() => void) | undefined
  const store = {
    poll: () => {
      polls++
      return new Promise<never[]>((resolve) => {
        answer = () => resolve([])
      })
    },
    end: async () => undefined,
  } as unknown as ShapingStore
  const backend = new ClusterShapingBackend(store, { pollMs: 5 })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(polls, 1)
  answer?.()
  await backend.ready
  await waitFor(() => polls > 1, 'the next poll')
  backend.close()
  answer?.()
  await backend.ended
})
