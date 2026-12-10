import { it } from 'node:test'
import assert from 'node:assert/strict'
import { retryBusy } from '@haraka/core'

const busy = () => Object.assign(new Error('database is locked'), { errcode: 5 })

it('retries SQLITE_BUSY until the call succeeds', () => {
  let calls = 0
  retryBusy(() => {
    calls++
    if (calls < 3) throw busy()
  })
  assert.equal(calls, 3)
})

it('rethrows other errors at once, and BUSY after the deadline', () => {
  let calls = 0
  assert.throws(
    () =>
      retryBusy(() => {
        calls++
        throw Object.assign(new Error('disk I/O error'), { errcode: 10 })
      }),
    /disk I\/O/,
  )
  assert.equal(calls, 1)
  assert.throws(
    () =>
      retryBusy(() => {
        throw busy()
      }, 20),
    /locked/,
  )
})
