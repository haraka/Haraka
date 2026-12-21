import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FORBIDDEN_NAME_CHARS, MAX_DEPTH, MAX_NAME_BYTES } from '#files'
import { draftCapability, fileNodeAccountCapability } from '../../../src/jmap/files/capability.ts'

describe('FileNode account capability (D22 §2.1)', () => {
  const cap = fileNodeAccountCapability({ mayCreateTopLevel: true, base: 'https://mail.example.com' })

  it('names every property with the store limits', () => {
    assert.deepEqual(Object.keys(cap).toSorted(), [
      'caseInsensitiveNames',
      'fileNodeQuerySortOptions',
      'forbiddenNameChars',
      'maxFileNodeDepth',
      'maxSizeFileNodeName',
      'mayCreateTopLevelFileNode',
      'supportedNodeTypes',
      'webTrashUrl',
      'webUrlTemplate',
      'webWriteUrlTemplate',
    ])
    assert.equal(cap.maxFileNodeDepth, MAX_DEPTH)
    assert.equal(cap.maxSizeFileNodeName, MAX_NAME_BYTES)
    assert.equal(cap.forbiddenNameChars, FORBIDDEN_NAME_CHARS)
    assert.equal(cap.caseInsensitiveNames, true)
    assert.deepEqual(cap.supportedNodeTypes, ['Directory', 'File'])
  })

  it('offers id and name sorting and the draft minimum name size', () => {
    assert.ok(cap.fileNodeQuerySortOptions.includes('id'))
    assert.ok(cap.fileNodeQuerySortOptions.includes('name'))
    assert.ok(cap.maxSizeFileNodeName >= 100)
  })

  it('has a write URL with {id} as its only variable', () => {
    assert.equal(cap.webWriteUrlTemplate, 'https://mail.example.com/jmap/files/write/{id}')
  })

  it('carries the top-level right of the account', () => {
    assert.equal(fileNodeAccountCapability({ mayCreateTopLevel: false, base: '' }).mayCreateTopLevelFileNode, false)
  })

  it('marks the draft revision as experimental', () => {
    assert.deepEqual(draftCapability, { draft: 'draft-ietf-jmap-filenode', revision: 22, experimental: true })
  })
})
