import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { FileNodeId } from '#files'
import { MemoryFilesTables } from '#store'
import { nodeRow } from '../../../../../conformance/files/tables-kit.ts'

describe('memory files tables', () => {
  it('joins a unit that starts inside another', () => {
    const t = new MemoryFilesTables()
    assert.throws(() =>
      t.atomic(() => {
        t.atomic(() => t.putNode(nodeRow({ id: 'a', parent: null })))
        throw new Error('outer')
      }),
    )
    assert.equal(t.node('a' as FileNodeId), undefined)
  })

  it('refuses to walk a cycle', () => {
    const t = new MemoryFilesTables()
    t.putNode(nodeRow({ id: 'a', parent: 'b' as FileNodeId }))
    t.putNode(nodeRow({ id: 'b', parent: 'a' as FileNodeId }))
    assert.throws(() => t.ancestors('a' as FileNodeId), /cycle/)
  })
})
