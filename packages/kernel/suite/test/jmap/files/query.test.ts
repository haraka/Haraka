import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Json } from '../support.ts'
import { type Who, world } from './kit.ts'

/** top (dir) > mid (dir) > leaf.txt, plus a.txt (10 bytes, text/plain), B.png (3 bytes, image/png) at the top. */
async function fixture(alice: Who) {
  const top = await alice.dir('top')
  const mid = await alice.dir('mid', top)
  const leaf = await alice.file('leaf.txt', 'leaf', mid)
  const a = await alice.file('a.txt', '0123456789', null, { mediaType: 'text/plain' })
  const b = await alice.file('B.png', 'png', null, { mediaType: 'image/png', executable: true })
  const trash = await alice.trash()
  return { top, mid, leaf, a, b, trash }
}

describe('FileNode query: filter (FILENODE.md §14.9)', () => {
  it('Q01 returns all nodes and a state equal to get', async () => {
    const { alice } = await world()
    await fixture(alice)
    const q = await alice.query({})
    assert.equal(q.ids.length, 6)
    assert.equal(q.canCalculateChanges, true)
    assert.equal(q.queryState, await alice.state())
  })

  it('Q02 filters isTopLevel', async () => {
    const { alice } = await world()
    await fixture(alice)
    assert.deepEqual(await alice.names({ filter: { isTopLevel: true }, sort: [{ property: 'name' }] }), [
      'a.txt',
      'B.png',
      'top',
      'Trash',
    ])
    assert.deepEqual(await alice.names({ filter: { isTopLevel: false }, sort: [{ property: 'name' }] }), [
      'leaf.txt',
      'mid',
    ])
  })

  it('Q03 filters parentId', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    assert.deepEqual(await alice.names({ filter: { parentId: f.top } }), ['mid'])
  })

  it('Q04 filters ancestorId over the whole subtree without the node itself', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    assert.deepEqual(await alice.names({ filter: { ancestorId: f.top }, sort: [{ property: 'name' }] }), [
      'leaf.txt',
      'mid',
    ])
  })

  it('Q05 filters descendantId to the ancestors of a node', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    assert.deepEqual(await alice.names({ filter: { descendantId: f.leaf }, sort: [{ property: 'name' }] }), [
      'mid',
      'top',
    ])
  })

  it('Q06 counts depth from the top level', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    assert.equal((await alice.query({ depth: 0 })).ids.length, 4)
    assert.deepEqual(await alice.names({ filter: { ancestorId: f.top }, depth: 1 }), ['mid'])
  })

  it('Q07 refuses a negative or non-integer depth', async () => {
    const { alice } = await world()
    for (const depth of [-1, 'x'])
      assert.equal(
        await alice.fails('FileNode/query', { accountId: alice.acc, depth }),
        'invalidArguments',
        String(depth),
      )
  })

  it('Q08 filters nodeType', async () => {
    const { alice } = await world()
    await fixture(alice)
    assert.deepEqual(await alice.names({ filter: { nodeType: 'File' }, sort: [{ property: 'name' }] }), [
      'a.txt',
      'B.png',
      'leaf.txt',
    ])
    assert.equal((await alice.query({ filter: { nodeType: 'Directory' } })).ids.length, 3)
  })

  it('Q09 filters hasAnyRole false to Directories without a role', async () => {
    const { alice } = await world()
    await fixture(alice)
    assert.deepEqual(await alice.names({ filter: { hasAnyRole: false }, sort: [{ property: 'name' }] }), ['mid', 'top'])
  })

  it('Q10 filters isExecutable false to non-executable Files', async () => {
    const { alice } = await world()
    await fixture(alice)
    assert.deepEqual(await alice.names({ filter: { isExecutable: false }, sort: [{ property: 'name' }] }), [
      'a.txt',
      'leaf.txt',
    ])
  })

  it('Q11 finds the Trash by role', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    assert.deepEqual((await alice.query({ filter: { role: 'trash' } })).ids, [f.trash])
  })

  it('Q12 filters blobId', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    const blobId = (await alice.node(f.a)).blobId
    assert.deepEqual((await alice.query({ filter: { blobId } })).ids, [f.a])
  })

  it('Q13 excludes at createdBefore and includes at createdAfter, at exactly the value', async () => {
    const { alice } = await world()
    const id = await alice.dir('x', null, { created: '2026-05-05T00:00:00Z' })
    const at = '2026-05-05T00:00:00Z'
    assert.equal((await alice.query({ filter: { createdBefore: at, nodeType: 'Directory', name: 'x' } })).ids.length, 0)
    assert.deepEqual((await alice.query({ filter: { createdAfter: at, name: 'x' } })).ids, [id])
  })

  it('Q14 applies the same boundaries to modified and accessed', async () => {
    const { alice } = await world()
    const id = await alice.dir('x', null, { modified: '2026-05-05T00:00:00Z', accessed: '2026-06-06T00:00:00Z' })
    for (const [before, after, at] of [
      ['modifiedBefore', 'modifiedAfter', '2026-05-05T00:00:00Z'],
      ['accessedBefore', 'accessedAfter', '2026-06-06T00:00:00Z'],
    ] as const) {
      assert.equal((await alice.query({ filter: { [before]: at, name: 'x' } })).ids.length, 0, before)
      assert.deepEqual((await alice.query({ filter: { [after]: at, name: 'x' } })).ids, [id], after)
    }
  })

  it('Q15 includes minSize and excludes maxSize at the size', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    assert.deepEqual((await alice.query({ filter: { minSize: 10 } })).ids, [f.a])
    assert.equal((await alice.query({ filter: { maxSize: 10, name: 'a.txt' } })).ids.length, 0)
  })

  it('Q16 drops Directories at minSize 0', async () => {
    const { alice } = await world()
    await fixture(alice)
    assert.equal((await alice.query({ filter: { minSize: 0 } })).ids.length, 3)
  })

  it('Q17 matches name by exact octets', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    assert.deepEqual((await alice.query({ filter: { name: 'a.txt' } })).ids, [f.a])
    assert.equal((await alice.query({ filter: { name: 'A.TXT' } })).ids.length, 0)
  })

  it('Q18 matches nameMatch globs case-insensitively', async () => {
    const { alice } = await world()
    await alice.dir('abc')
    await alice.dir('a\ud83d\ude00c')
    await alice.dir('[abc]x')
    await alice.file('Report.TXT')
    const match = async (nameMatch: string) =>
      (await alice.names({ filter: { nameMatch }, sort: [{ property: 'name' }] })).filter((n) => n !== 'Trash')
    assert.deepEqual(await match('*.txt'), ['Report.TXT'])
    assert.deepEqual(await match('a?c'), ['abc', 'a\ud83d\ude00c'].toSorted())
    assert.deepEqual(await match('[abc]*'), ['[abc]x'])
  })

  it('Q19 matches mediaType and mediaTypeMatch for Files only', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    assert.deepEqual((await alice.query({ filter: { mediaType: 'image/png' } })).ids, [f.b])
    assert.deepEqual((await alice.query({ filter: { mediaTypeMatch: 'image/*' } })).ids, [f.b])
  })

  it('Q20 matches text in the name or media type, case-insensitively', async () => {
    const { alice } = await world()
    const f = await fixture(alice)
    assert.deepEqual((await alice.query({ filter: { text: 'LEAF' } })).ids, [f.leaf])
    assert.deepEqual((await alice.query({ filter: { text: 'image' } })).ids, [f.b])
  })

  it('Q21 has no body condition', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/query', { accountId: alice.acc, filter: { body: 'x' } }),
      'unsupportedFilter',
    )
  })

  it('Q22 refuses an unknown condition', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/query', { accountId: alice.acc, filter: { colour: 'x' } }),
      'unsupportedFilter',
    )
  })

  it('Q23 refuses a value of the wrong type', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/query', { accountId: alice.acc, filter: { isTopLevel: 'yes' } }),
      'invalidArguments',
    )
  })

  it('Q24 combines AND, OR and NOT', async () => {
    const { alice } = await world()
    await fixture(alice)
    const sorted = [{ property: 'name' }]
    const files = { nodeType: 'File' }
    assert.deepEqual(
      await alice.names({ filter: { operator: 'AND', conditions: [files, { isTopLevel: true }] }, sort: sorted }),
      ['a.txt', 'B.png'],
    )
    assert.deepEqual(
      await alice.names({ filter: { operator: 'OR', conditions: [{ name: 'top' }, { name: 'mid' }] }, sort: sorted }),
      ['mid', 'top'],
    )
    assert.deepEqual(
      await alice.names({ filter: { operator: 'NOT', conditions: [files, { name: 'top' }] }, sort: sorted }),
      ['mid', 'Trash'],
    )
  })

  it('Q25 refuses a filter nested 17 deep and one with 257 conditions', async () => {
    const { alice } = await world()
    let deep: Json = { name: 'x' }
    for (let i = 0; i < 17; i++) deep = { operator: 'AND', conditions: [deep] }
    assert.equal(await alice.fails('FileNode/query', { accountId: alice.acc, filter: deep }), 'unsupportedFilter')
    const wide = { operator: 'OR', conditions: Array.from({ length: 257 }, () => ({ name: 'x' })) }
    assert.equal(await alice.fails('FileNode/query', { accountId: alice.acc, filter: wide }), 'unsupportedFilter')
  })
})

describe('FileNode query: sort and paging', () => {
  it('Q26 sorts by id, name with the default collation and with unicode-casemap', async () => {
    const { alice } = await world()
    const ids = [await alice.dir('b'), await alice.dir('A'), await alice.dir('c')]
    const byId = (await alice.query({ sort: [{ property: 'id' }] })).ids as string[]
    assert.deepEqual(byId, [...byId].sort())
    assert.deepEqual((await alice.names({ sort: [{ property: 'name' }] })).slice(0, 3), ['A', 'b', 'c'])
    assert.deepEqual(
      (await alice.names({ sort: [{ property: 'name', collation: 'i;unicode-casemap' }] })).slice(0, 3),
      ['A', 'b', 'c'],
    )
    assert.ok(ids.length)
  })

  it('Q27 sorts by name descending with ties by id', async () => {
    const { alice } = await world()
    await alice.dir('a')
    await alice.dir('b')
    assert.deepEqual((await alice.names({ sort: [{ property: 'name', isAscending: false }] })).slice(0, 3), [
      'Trash',
      'b',
      'a',
    ])
  })

  it('Q28 sorts by tree with each Directory before its descendants', async () => {
    const { alice } = await world()
    await fixture(alice)
    assert.deepEqual(await alice.names({ sort: [{ property: 'tree' }] }), [
      'a.txt',
      'B.png',
      'top',
      'mid',
      'leaf.txt',
      'Trash',
    ])
  })

  it('Q29 keeps kept nodes at their tree position when a filter drops their parent', async () => {
    const { alice } = await world()
    await fixture(alice)
    assert.deepEqual(await alice.names({ filter: { nodeType: 'File' }, sort: [{ property: 'tree' }] }), [
      'a.txt',
      'B.png',
      'leaf.txt',
    ])
  })

  it('Q30 sorts by nodeType then name', async () => {
    const { alice } = await world()
    await fixture(alice)
    assert.deepEqual(await alice.names({ sort: [{ property: 'nodeType' }, { property: 'name' }] }), [
      'mid',
      'top',
      'Trash',
      'a.txt',
      'B.png',
      'leaf.txt',
    ])
  })

  it('Q31 sorts Directories before Files by size ascending, then Files by size', async () => {
    const { alice } = await world()
    await fixture(alice)
    assert.deepEqual(await alice.names({ sort: [{ property: 'size' }, { property: 'name' }] }), [
      'mid',
      'top',
      'Trash',
      'B.png',
      'leaf.txt',
      'a.txt',
    ])
  })

  it('Q32 sorts size descending with Directories last', async () => {
    const { alice } = await world()
    await fixture(alice)
    const names = await alice.names({ sort: [{ property: 'size', isAscending: false }, { property: 'name' }] })
    assert.deepEqual(names.slice(0, 3), ['a.txt', 'leaf.txt', 'B.png'])
  })

  it('Q33 refuses an unknown sort property and accessed', async () => {
    const { alice } = await world()
    for (const property of ['colour', 'accessed'])
      assert.equal(
        await alice.fails('FileNode/query', { accountId: alice.acc, sort: [{ property }] }),
        'unsupportedSort',
        property,
      )
  })

  it('Q34 refuses an unknown collation', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/query', { accountId: alice.acc, sort: [{ property: 'name', collation: 'i;octet' }] }),
      'unsupportedSort',
    )
  })

  it('Q35 pages as slices of the full result', async () => {
    const { alice } = await world()
    for (const n of 'abcdefg') await alice.dir(n)
    const sort = [{ property: 'name' }]
    const all = (await alice.query({ sort })).ids as string[]
    assert.deepEqual((await alice.query({ sort, position: 2, limit: 3 })).ids, all.slice(2, 5))
    assert.deepEqual((await alice.query({ sort, position: -2 })).ids, all.slice(-2))
    const page = await alice.query({ sort, position: -100, limit: 2 })
    assert.deepEqual([page.position, page.ids], [0, all.slice(0, 2)])
  })

  it('Q36 reports the cap as limit', async () => {
    const { alice } = await world()
    const q = await alice.query({ limit: 100_000 })
    assert.equal(q.limit, 500)
  })

  it('Q37 positions at an anchor and refuses an unknown one', async () => {
    const { alice } = await world()
    for (const n of 'abcdef') await alice.dir(n)
    const sort = [{ property: 'name' }]
    const all = (await alice.query({ sort })).ids as string[]
    const q = await alice.query({ sort, anchor: all[3], anchorOffset: -1, limit: 2 })
    assert.deepEqual([q.position, q.ids], [2, all.slice(2, 4)])
    assert.equal(await alice.fails('FileNode/query', { accountId: alice.acc, anchor: 'Fnone' }), 'anchorNotFound')
  })

  it('Q38 gives total only when asked', async () => {
    const { alice } = await world()
    await alice.dir('d')
    assert.equal((await alice.query({})).total, undefined)
    assert.equal((await alice.query({ calculateTotal: true })).total, 2)
  })

  it('refuses malformed paging arguments', async () => {
    const { alice } = await world()
    for (const bad of [{ position: 'x' }, { limit: -1 }, { sort: 'name' }, { filter: [] }])
      assert.equal(
        await alice.fails('FileNode/query', { accountId: alice.acc, ...bad }),
        'invalidArguments',
        JSON.stringify(bad),
      )
  })
})
