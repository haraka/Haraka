import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BlobId } from 'haraka/core'
import { fileEtag, type FileNode, parseEtag, parseEtagList, quoteEtag, strongMatch } from '#files'

const file = { type: 'file', blob: 'ab12' as BlobId, modseq: 7n } satisfies Pick<FileNode, 'type' | 'blob' | 'modseq'>
const dir = { type: 'directory', blob: null, modseq: 9n } satisfies Pick<FileNode, 'type' | 'blob' | 'modseq'>

describe('fileEtag', () => {
  it('is the blob id of a file, whatever else changes', () => {
    assert.equal(fileEtag(file), 'ab12')
    assert.equal(fileEtag({ ...file, modseq: 99n }), 'ab12')
  })

  it('is D<modseq> for a directory', () => {
    assert.equal(fileEtag(dir), 'D9')
  })

  it('is quoted and strong in a header', () => {
    assert.equal(quoteEtag('ab12'), '"ab12"')
  })
})

describe('parseEtag', () => {
  it('reads strong and weak tags', () => {
    assert.deepEqual(parseEtag('"x"'), { weak: false, value: 'x' })
    assert.deepEqual(parseEtag(' W/"x" '), { weak: true, value: 'x' })
    assert.deepEqual(parseEtag('""'), { weak: false, value: '' })
  })

  for (const bad of ['x', '"x', 'x"', '"', 'W/x', '"a"b"', ''])
    it(`refuses ${JSON.stringify(bad)}`, () => assert.equal(parseEtag(bad), null))
})

describe('strongMatch', () => {
  it('matches only an equal strong tag', () => {
    assert.equal(strongMatch('"ab12"', 'ab12'), true)
    assert.equal(strongMatch('"ab13"', 'ab12'), false)
    assert.equal(strongMatch('W/"ab12"', 'ab12'), false)
    assert.equal(strongMatch('ab12', 'ab12'), false)
  })
})

describe('parseEtagList', () => {
  it('reads * and lists, a comma inside a tag included', () => {
    assert.equal(parseEtagList(' * '), '*')
    assert.deepEqual(parseEtagList('"a", W/"b" ,"c,d"'), [
      { weak: false, value: 'a' },
      { weak: true, value: 'b' },
      { weak: false, value: 'c,d' },
    ])
    assert.deepEqual(parseEtagList('"a"'), [{ weak: false, value: 'a' }])
  })

  it('refuses a list with a malformed member or an empty one', () => {
    for (const bad of ['', '"a",', 'a', '"a" "b"', ',']) assert.equal(parseEtagList(bad), null, bad)
  })
})
