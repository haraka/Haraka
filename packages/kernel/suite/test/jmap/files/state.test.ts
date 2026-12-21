import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { filesState, parseFilesState, parseQuotaState, quotaState } from '../../../src/jmap/files/state.ts'

describe('FileNode state', () => {
  it('is the token with an f prefix and parses back', () => {
    assert.equal(filesState(12n), 'f12')
    assert.equal(parseFilesState('f12'), 12n)
    assert.equal(parseFilesState('f0'), 0n)
  })

  it('refuses mail and groupware states and malformed text', () => {
    for (const bad of ['12', 'g12', 'f', 'f01', 'f-1', 'F1', 'f1.2', '', 'f12345678901234567890'])
      assert.equal(parseFilesState(bad), null, bad)
  })
})

describe('Quota state', () => {
  it('is the plain mail state without files', () => {
    assert.equal(quotaState(7n, null), '7')
    assert.deepEqual(parseQuotaState('7'), { mail: 7n, files: null })
  })

  it('holds both halves with files, and a files-only account counts mail as 0', () => {
    assert.equal(quotaState(7n, 3n), '7.f3')
    assert.deepEqual(parseQuotaState('7.f3'), { mail: 7n, files: 3n })
    assert.equal(quotaState(null, 3n), '0.f3')
  })

  it('refuses malformed states', () => {
    for (const bad of ['', 'f3', '7.3', '7.g3', '7.f', '7.f3.f4']) assert.equal(parseQuotaState(bad), null, bad)
  })
})
