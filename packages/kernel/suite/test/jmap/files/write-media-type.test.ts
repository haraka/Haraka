import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { writeMediaType } from '../../../src/jmap/files/write.ts'

describe('writeMediaType (RFC 9110 §8.3)', () => {
  it('keeps type/subtype in lower case and drops the parameters', () => {
    assert.equal(writeMediaType('text/plain; charset=utf-8'), 'text/plain')
    assert.equal(writeMediaType('Text/Plain;charset="a;b"; x=y'), 'text/plain')
    assert.equal(writeMediaType('application/vnd.api+json'), 'application/vnd.api+json')
  })

  it('defaults to application/octet-stream without the header', () => {
    assert.equal(writeMediaType(null), 'application/octet-stream')
  })

  it('refuses a malformed value', () => {
    for (const bad of [
      '',
      'nonsense',
      'text/',
      '/plain',
      'text/plain;',
      'text/plain; charset',
      'a b/c',
      'text/plain; x=y z',
    ])
      assert.equal(writeMediaType(bad), null, JSON.stringify(bad))
  })
})
