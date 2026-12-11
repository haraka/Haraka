import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { splitDetail, toAddress } from '../../src/deliver/index.ts'

describe('toAddress', () => {
  it('lower-cases the host and keeps the local part', () => {
    const a = toAddress('Alice@Example.COM')
    assert.deepEqual(
      [a.address, a.user, a.host, a.original],
      ['Alice@example.com', 'Alice', 'example.com', 'Alice@Example.COM'],
    )
    assert.equal(a.format(), '<Alice@example.com>')
    assert.equal(a.isNull(), false)
  })

  it('handles the null sender and a bare local part', () => {
    const n = toAddress('')
    assert.deepEqual([n.address, n.user, n.host, n.isNull(), n.format()], ['', null, null, true, '<>'])
    assert.deepEqual([toAddress('postmaster').user, toAddress('postmaster').host], ['postmaster', null])
  })
})

describe('splitDetail', () => {
  it('splits at the first separator (RFC 5233)', () => {
    assert.deepEqual(splitDetail('bob+a+b@example.com', '+'), { base: 'bob@example.com', detail: 'a+b' })
    assert.deepEqual(splitDetail('bob--x', '--'), { base: 'bob', detail: 'x' })
    assert.equal(splitDetail('+x@example.com', '+'), null)
    assert.equal(splitDetail('bob@example.com', '+'), null)
  })
})
