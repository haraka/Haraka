import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Json } from '../support.ts'
import { world } from './kit.ts'

describe('FileNode update, move and rename (FILENODE.md §14.4)', () => {
  it('U01 renames a File and reports changed but not modified', async () => {
    const { alice } = await world()
    const id = await alice.file('a')
    const before = await alice.node(id)
    const r = await alice.set({ update: { [id]: { name: 'b' } } })
    assert.ok(r.updated[id].changed)
    const after = await alice.node(id)
    assert.deepEqual([after.name, after.modified], ['b', before.modified])
  })

  it('U02 moves a File to a Directory and to the top level without touching modified', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const id = await alice.file('f')
    const before = await alice.node(id)
    await alice.set({ update: { [id]: { parentId: d } } })
    assert.equal((await alice.node(id)).parentId, d)
    await alice.set({ update: { [id]: { parentId: null } } })
    const after = await alice.node(id)
    assert.deepEqual([after.parentId, after.modified], [null, before.modified])
  })

  it('U03 refuses a move of a Directory into itself or its subtree', async () => {
    const { alice } = await world()
    const a = await alice.dir('a')
    const b = await alice.dir('b', a)
    const r = await alice.set({ update: { [a]: { parentId: b } } })
    assert.deepEqual(r.notUpdated[a].properties, ['parentId'])
    const s = await alice.set({ update: { [a]: { parentId: a } } })
    assert.deepEqual(s.notUpdated[a].properties, ['parentId'])
  })

  it('U04 refuses a move under a File', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const d = await alice.dir('d')
    const r = await alice.set({ update: { [d]: { parentId: f } } })
    assert.equal(r.notUpdated[d].type, 'invalidProperties')
  })

  it('U05 refuses to change @type', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const r = await alice.set({ update: { [d]: { '@type': 'File' } } })
    assert.equal(r.notUpdated[d].type, 'invalidProperties')
  })

  it('U06 takes a server-set size equal to the current one and refuses another', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'four')
    const ok = await alice.set({ update: { [f]: { size: 4 } } })
    assert.ok(f in ok.updated)
    const bad = await alice.set({ update: { [f]: { size: 5 } } })
    assert.deepEqual(bad.notUpdated[f].properties, ['size'])
  })

  it('U07 sets defaults and the server time for null', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'x', null, {
      mediaType: 'text/html',
      executable: true,
      modified: '2020-01-01T00:00:00Z',
    })
    const r = await alice.set({ update: { [f]: { mediaType: null, executable: null, modified: null } } })
    const n = await alice.node(f)
    assert.deepEqual([n.mediaType, n.executable], ['application/octet-stream', false])
    assert.equal(r.updated[f].modified, n.modified)
    assert.ok(Date.parse(n.modified) > Date.parse('2026-01-01T00:00:00Z'))
  })

  it('U08 refuses overlapping patch keys', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const r = await alice.set({ update: { [d]: { shareWith: {}, [`shareWith/${bob.pid}`]: { mayRead: true } } } })
    assert.equal(r.notUpdated[d].type, 'invalidPatch')
  })

  it('U09 refuses a patch path whose parent is missing', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const r = await alice.set({ update: { [d]: { [`shareWith/${bob.pid}/mayRead`]: true } } })
    assert.equal(r.notUpdated[d].type, 'invalidPatch')
  })

  it('U10 reports an unknown id as notFound', async () => {
    const { alice } = await world()
    const r = await alice.set({ update: { Fnone: { name: 'x' } } })
    assert.equal(r.notUpdated.Fnone.type, 'notFound')
  })

  it('U11 answers willDestroy for an update of a node destroyed in the same call', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const r = await alice.set({ update: { [f]: { name: 'g' } }, destroy: [f] })
    assert.equal(r.notUpdated[f].type, 'willDestroy')
    assert.deepEqual(r.destroyed, [f])
  })

  it('U12 replaces the blob, reports size and changed, and keeps modified', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'one')
    const before = await alice.node(f)
    const blobId = await alice.upload('longer')
    const r = await alice.set({ update: { [f]: { blobId } } })
    assert.equal(r.updated[f].size, 6)
    assert.ok(r.updated[f].changed)
    const after = await alice.node(f)
    assert.equal(after.modified, before.modified)
    assert.equal(await alice.body(await alice.download(blobId)), 'longer')
  })

  it('U13 refuses a null blobId', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const r = await alice.set({ update: { [f]: { blobId: null } } })
    assert.equal(r.notUpdated[f].type, 'invalidProperties')
  })

  it('U14 swaps two names in one call', async () => {
    const { alice } = await world()
    const a = await alice.file('a')
    const b = await alice.file('b')
    const r = await alice.set({ update: { [a]: { name: 'b' }, [b]: { name: 'a' } } })
    assert.ok(a in r.updated && b in r.updated, JSON.stringify(r))
    assert.deepEqual([(await alice.node(a)).name, (await alice.node(b)).name], ['b', 'a'])
  })

  it('U15 refuses a rename to a taken name, naming the holder', async () => {
    const { alice } = await world()
    const a = await alice.file('a')
    const b = await alice.file('b')
    const r = await alice.set({ update: { [a]: { name: 'b' } } })
    assert.deepEqual([r.notUpdated[a].type, r.notUpdated[a].existingId], ['alreadyExists', b])
  })

  it('U16 lets the first update in key order win two renames to one name', async () => {
    const { alice } = await world()
    const x = await alice.file('x')
    const y = await alice.file('y')
    const r = await alice.set({ update: { [x]: { name: 'z' }, [y]: { name: 'z' } } })
    assert.ok(x in r.updated)
    assert.deepEqual([r.notUpdated[y].type, r.notUpdated[y].existingId], ['alreadyExists', x])
  })

  it('U17 destroys a name and creates it again in one call', async () => {
    const { alice } = await world()
    const old = await alice.file('a')
    const blobId = await alice.upload('new')
    const r = await alice.set({ destroy: [old], create: { n: { '@type': 'File', parentId: null, name: 'a', blobId } } })
    assert.deepEqual(r.destroyed, [old])
    assert.notEqual(r.created.n.id, old)
  })

  it('U18 creates a name twice in one call', async () => {
    const { alice } = await world()
    const r = await alice.set({
      create: {
        a: { '@type': 'Directory', parentId: null, name: 'n' },
        b: { '@type': 'Directory', parentId: null, name: 'n' },
      },
    })
    assert.ok(r.created.a)
    assert.deepEqual([r.notCreated.b.type, r.notCreated.b.existingId], ['alreadyExists', r.created.a.id])
  })

  it('U19 refuses the move of two that closes a cycle, and keeps the tree acyclic', async () => {
    const { alice } = await world()
    const a = await alice.dir('a')
    const b = await alice.dir('b')
    const r = await alice.set({ update: { [a]: { parentId: b }, [b]: { parentId: a } } })
    assert.equal(Object.keys(r.updated ?? {}).length, 1)
    assert.deepEqual(r.notUpdated[b].properties, ['parentId'])
    assert.deepEqual([(await alice.node(a)).parentId, (await alice.node(b)).parentId], [b, null])
  })

  it('U20 changes only isSubscribed without touching changed', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    await alice.share(d, bob)
    const before = await bob.node(d, ['changed', 'isSubscribed'], alice.acc)
    const r = await bob.set({ update: { [d]: { isSubscribed: !before.isSubscribed } } }, alice.acc)
    assert.equal(r.updated[d], null)
    const after = await bob.node(d, ['changed', 'isSubscribed'], alice.acc)
    assert.deepEqual([after.isSubscribed, after.changed], [!before.isSubscribed, before.changed])
  })

  it('U21 applies a valid update next to a failed one', async () => {
    const { alice } = await world()
    const a = await alice.file('a')
    const b = await alice.file('b')
    const r: Json = await alice.set({ update: { [a]: { name: 'a2' }, [b]: { name: '' } } })
    assert.ok(a in r.updated)
    assert.equal(r.notUpdated[b].type, 'invalidProperties')
    assert.equal((await alice.node(a)).name, 'a2')
  })
})
