import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HarakaError, type PrincipalId } from 'haraka/core'
import { type FileLock, type FileNodeId, FilesError } from '#files'

const lock: FileLock = {
  token: 'urn:uuid:1',
  node: 'N1' as FileNodeId,
  principal: 'p1' as PrincipalId,
  owner: null,
  infinite: true,
  expiresAt: 5,
}

describe('FilesError', () => {
  it('is a HarakaError with a code and no details by default', () => {
    const e = new FilesError('FILES_NO_NODE', 'gone')
    assert.ok(e instanceof HarakaError)
    assert.equal(e.code, 'FILES_NO_NODE')
    assert.equal(e.temporary, false)
    assert.equal(e.existingId, null)
    assert.equal(e.blocked, null)
    assert.equal(e.lock, null)
    assert.equal(e.reason, null)
    assert.equal(e.name, 'FilesError')
  })

  it('carries what an adapter needs to answer: the holder of a name, the blocking lock and node, the rule', () => {
    const e = new FilesError('FILES_LOCKED', 'locked', {
      temporary: true,
      existingId: 'N2' as FileNodeId,
      blocked: 'N3' as FileNodeId,
      lock,
      reason: 'x',
    })
    assert.equal(e.temporary, true)
    assert.equal(e.existingId, 'N2')
    assert.equal(e.blocked, 'N3')
    assert.equal(e.lock, lock)
    assert.equal(e.reason, 'x')
  })
})
