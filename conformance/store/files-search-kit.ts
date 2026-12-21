import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BlobId } from 'haraka/core'
import type { FileNodeId, FileQuery } from 'haraka-suite/files'
import { type FileNodeRow, filesTables as t } from 'haraka-suite/store'
import { type FilesTablesHarness, nodeRow } from '../files/tables-kit.ts'

const id = (s: string) => s as FileNodeId
const blob = (c: string) => c.repeat(64) as BlobId

const file = (over: Omit<Partial<FileNodeRow>, 'id'> & { readonly id: string }) =>
  nodeRow({ type: 'file', blob: blob('a'), size: 3, mediaType: 'text/plain', ...over })

/** root > Docs > (a.txt, B > c.txt); root > Trash; root > z.bin. */
const TREE: readonly FileNodeRow[] = [
  nodeRow({ id: 'root', parent: null, name: '', nameKey: '', role: 'root' }),
  nodeRow({ id: 'trash', name: 'Trash', role: 'trash' }),
  nodeRow({ id: 'docs', name: 'Docs' }),
  file({ id: 'a', name: 'a.txt', parent: id('docs') }),
  nodeRow({ id: 'b', name: 'B', parent: id('docs') }),
  file({ id: 'c', name: 'c.txt', parent: id('b'), blob: blob('b'), size: 7 }),
  file({ id: 'z', name: 'z.bin', size: 50, created: 3000, modified: 3000, mediaType: 'application/octet-stream' }),
]

/**
 * What a SQL driver does beyond the contract: it narrows `search` by the plain conditions of the filter. The memory
 * tables return every row and leave all filtering to the engine, so a driver may drop a row only when no filter
 * match is possible.
 */
export function filesSearchTests(h: FilesTablesHarness): void {
  describe(`${h.name} files tables: search narrowing`, () => {
    async function found(filter: FileQuery['filter']): Promise<string[]> {
      const inst = await h.open()
      try {
        await inst.run(function* () {
          for (const row of TREE) yield* t.putNode(row)
        })
        const { rows } = await inst.run(() => t.search({ filter, sort: [], depth: null }, '', 100))
        return rows.map((r) => r.id)
      } finally {
        await inst.destroy()
      }
    }

    it('keeps what the plain conditions of a filter can match, alone or inside AND', async () => {
      assert.deepEqual(await found({ parentId: id('docs') }), ['a', 'b'])
      assert.deepEqual(await found({ isTopLevel: true, nodeType: 'file' }), ['z'])
      assert.deepEqual(await found({ isTopLevel: false, nodeType: 'file' }), ['a', 'c'])
      assert.deepEqual(await found({ nodeType: 'directory', parentId: id('docs') }), ['b'])
      assert.deepEqual(await found({ role: 'trash' }), ['trash'])
      assert.deepEqual(await found({ hasAnyRole: true }), ['trash'])
      assert.deepEqual(await found({ hasAnyRole: false }), ['a', 'b', 'c', 'docs', 'z'])
      assert.deepEqual(await found({ blobId: blob('b') }), ['c'])
      assert.deepEqual(await found({ isExecutable: true }), [])
      assert.equal((await found({ isExecutable: false })).length, 6)
      assert.deepEqual(await found({ createdAfter: 3000 }), ['z'])
      assert.deepEqual(await found({ createdAfter: 3001 }), [])
      assert.equal((await found({ createdBefore: 3000 })).length, 5)
      assert.deepEqual(await found({ modifiedAfter: 3000 }), ['z'])
      assert.deepEqual(await found({ modifiedBefore: 1000 }), [])
      assert.deepEqual(await found({ accessedAfter: 1001 }), [])
      assert.equal((await found({ accessedBefore: 1001 })).length, 6)
      assert.deepEqual(await found({ nodeType: 'file', minSize: 7, maxSize: 50 }), ['c'])
      assert.deepEqual(
        await found({
          operator: 'AND',
          conditions: [{ nodeType: 'file' }, { operator: 'AND', conditions: [{ minSize: 50 }] }],
        }),
        ['z'],
      )
    })

    it('leaves OR, NOT and the text conditions to the engine: a superset comes back', async () => {
      const all = await found(null)
      assert.equal(all.length, 6)
      assert.deepEqual(await found({ operator: 'OR', conditions: [{ role: 'trash' }, { minSize: 50 }] }), all)
      assert.deepEqual(await found({ operator: 'NOT', conditions: [{ role: 'trash' }] }), all)
      assert.deepEqual(await found({ name: 'a.txt', nameMatch: '*', text: 'a', mediaType: 'x' }), all)
    })
  })
}
