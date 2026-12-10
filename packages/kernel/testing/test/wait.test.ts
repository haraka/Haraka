import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'

import { bounded, waitFor, waitForEvent } from '../src/index.ts'

describe('bounded', () => {
  it('returns the value of a promise that settles in time', async () => {
    assert.equal(await bounded(Promise.resolve(7), 'seven'), 7)
  })

  it('passes a rejection through', async () => {
    await assert.rejects(bounded(Promise.reject(new Error('boom')), 'boom'), /boom/)
  })

  it('names what it waited for when the bound passes', async () => {
    await assert.rejects(bounded(new Promise(() => {}), 'the reply', 1), /timed out after 1 ms waiting for the reply/)
  })
})

describe('waitFor', () => {
  it('returns the first value that is not undefined, null or false', async () => {
    const seen = [undefined, null, false, 0]
    assert.equal(await waitFor(() => seen.shift(), 'zero', { intervalMs: 0 }), 0)
  })

  it('awaits an async check', async () => {
    assert.equal(await waitFor(async () => 'ok', 'ok'), 'ok')
  })

  it('names what it waited for when the bound passes', async () => {
    await assert.rejects(
      waitFor(() => false, 'the flag', { timeoutMs: 0 }),
      /waiting for the flag/,
    )
  })
})

describe('waitForEvent', () => {
  it('returns the event arguments', async () => {
    const emitter = new EventEmitter()
    const next = waitForEvent(emitter, 'data')
    emitter.emit('data', 1, 2)
    assert.deepEqual(await next, [1, 2])
  })

  it('names the event when the bound passes', async () => {
    await assert.rejects(waitForEvent(new EventEmitter(), 'close', 1), /waiting for event 'close'/)
  })
})
