import assert from 'node:assert/strict'
import { it } from 'node:test'
import { FilesError, type FileLock, type FileNodeId } from '#files'
import { StoreError } from '#store'
import { fromWire, toWire } from '#store-sqlite'

it('sqlite files: a FilesError crosses the store-process wire with every field', () => {
  const lock: FileLock = {
    token: 'urn:uuid:1',
    node: 'N1' as FileNodeId,
    principal: 'p1' as FileLock['principal'],
    owner: '<owner/>',
    infinite: true,
    expiresAt: 5000,
  }
  const sent = new FilesError('FILES_LOCKED', 'locked', {
    temporary: true,
    existingId: 'N2' as FileNodeId,
    blocked: 'N3' as FileNodeId,
    lock,
    reason: 'because',
  })
  const got = fromWire(toWire(sent))
  assert.ok(got instanceof FilesError)
  assert.equal(got.code, 'FILES_LOCKED')
  assert.equal(got.message, 'locked')
  assert.equal(got.temporary, true)
  assert.equal(got.existingId, 'N2')
  assert.equal(got.blocked, 'N3')
  assert.deepEqual(got.lock, lock)
  assert.equal(got.reason, 'because')
})

it('sqlite files: a FilesError with no extras stays bare, and a StoreError stays a StoreError', () => {
  const got = fromWire(toWire(new FilesError('FILES_NO_NODE', 'gone'))) as FilesError
  assert.ok(got instanceof FilesError)
  assert.deepEqual([got.existingId, got.blocked, got.lock, got.reason, got.temporary], [null, null, null, null, false])
  assert.ok(fromWire(toWire(new StoreError('STORE_LIMIT', 'x'))) instanceof StoreError)
})
