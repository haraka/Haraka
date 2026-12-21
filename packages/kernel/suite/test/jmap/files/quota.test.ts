import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Json } from '../support.ts'
import { type Who, WRITE, world } from './kit.ts'

const objects = async (who: Who, using?: string[]) =>
  Object.fromEntries(
    ((await who.m('Quota/get', { accountId: who.acc, ids: null }, using)).list as Json[]).map((q) => [q.id, q]),
  )

describe('FileNode quota (FILENODE.md §14.17, CORE.md §4.2)', () => {
  it('QU01 lists the pool and the node count with FileNode in types', async () => {
    const { alice } = await world({ quota: 1000, maxNodes: 50 })
    const q = await objects(alice)
    assert.deepEqual(q.storage.types, ['Email', 'FileNode'])
    assert.deepEqual([q.storage.resourceType, q.storage.hardLimit], ['octets', 1000])
    assert.deepEqual([q.filenodes.resourceType, q.filenodes.types, q.filenodes.hardLimit], ['count', ['FileNode'], 50])
  })

  it('QU02 leaves FileNode out of the types without the capability in using', async () => {
    const { alice } = await world({ quota: 1000, maxNodes: 50 })
    const q = await objects(alice, [
      'urn:ietf:params:jmap:core',
      'urn:ietf:params:jmap:quota',
      'urn:ietf:params:jmap:mail',
    ])
    assert.deepEqual(q.storage.types, ['Email'])
    assert.equal(q.filenodes, undefined)
  })

  it('QU03 counts a File in octets and nodes', async () => {
    const { alice } = await world({ quota: 1000, maxNodes: 50 })
    const before = await objects(alice)
    await alice.file('f', 'x'.repeat(100))
    const after = await objects(alice)
    assert.equal(after.storage.used - before.storage.used, 100)
    assert.equal(after.filenodes.used - before.filenodes.used, 1)
  })

  it('QU04 counts a Directory as a node and no octets', async () => {
    const { alice } = await world({ quota: 1000, maxNodes: 50 })
    const before = await objects(alice)
    await alice.dir('d')
    const after = await objects(alice)
    assert.deepEqual([after.storage.used - before.storage.used, after.filenodes.used - before.filenodes.used], [0, 1])
  })

  it('QU05 gives the usage back on destroy', async () => {
    const { alice } = await world({ quota: 1000, maxNodes: 50 })
    const before = await objects(alice)
    const f = await alice.file('f', 'x'.repeat(100))
    await alice.set({ destroy: [f] })
    const after = await objects(alice)
    assert.deepEqual([after.storage.used, after.filenodes.used], [before.storage.used, before.filenodes.used])
  })

  it('QU06 changes nothing when a node moves to the Trash', async () => {
    const { alice } = await world({ quota: 1000, maxNodes: 50 })
    const f = await alice.file('f', 'x'.repeat(100))
    const before = await objects(alice)
    await alice.set({ update: { [f]: { parentId: await alice.trash() } } })
    const after = await objects(alice)
    assert.deepEqual([after.storage.used, after.filenodes.used], [before.storage.used, before.filenodes.used])
  })

  it('QU07 counts two Files with the same blob twice', async () => {
    const { alice } = await world({ quota: 1000 })
    const before = await objects(alice)
    await alice.file('a', 'x'.repeat(100))
    await alice.file('b', 'x'.repeat(100))
    assert.equal((await objects(alice)).storage.used - before.storage.used, 200)
  })

  it('QU08 has no object without a limit', async () => {
    const { alice } = await world()
    const q = await objects(alice)
    assert.equal(q.storage, undefined)
    assert.equal(q.filenodes, undefined)
  })

  it('QU09 refuses a create over the octet limit and the node limit', async () => {
    const { alice } = await world({ quota: 100, maxNodes: 3 })
    const blobId = await alice.upload('x'.repeat(200))
    const over = await alice.set({ create: { n: { '@type': 'File', parentId: null, name: 'f', blobId } } })
    assert.equal(over.notCreated.n.type, 'overQuota')
    await alice.dir('a')
    await alice.dir('b')
    await alice.dir('c')
    const count = await alice.set({ create: { n: { '@type': 'Directory', parentId: null, name: 'd' } } })
    assert.equal(count.notCreated.n.type, 'overQuota')
  })

  it('QU10 keeps the old content when a bigger blob would pass the limit', async () => {
    const { alice } = await world({ quota: 100 })
    const f = await alice.file('f', 'x'.repeat(50))
    const blobId = await alice.upload('y'.repeat(200))
    const r = await alice.set({ update: { [f]: { blobId } } })
    assert.equal(r.notUpdated[f].type, 'overQuota')
    assert.equal((await alice.node(f)).size, 50)
  })

  it('QU11 judges quota on the end state of one call', async () => {
    const { alice } = await world({ quota: 100 })
    const old = await alice.file('old', 'x'.repeat(80))
    const blobId = await alice.upload('y'.repeat(90))
    const r = await alice.set({
      destroy: [old],
      create: { n: { '@type': 'File', parentId: null, name: 'new', blobId } },
    })
    assert.deepEqual(r.destroyed, [old])
    assert.ok(r.created.n)
  })

  it('QU12 moves the Quota state and reports used as updated after a file change', async () => {
    const { alice } = await world({ quota: 1000 })
    const state = (await alice.m('Quota/get', { accountId: alice.acc, ids: [] })).state
    await alice.file('f', 'x')
    const r = await alice.m('Quota/changes', { accountId: alice.acc, sinceState: state })
    assert.deepEqual([r.updatedProperties, r.updated.includes('storage')], [['used'], true])
    assert.notEqual(r.newState, state)
  })

  it('QU13 leaves the file quota alone when only an email arrives', async () => {
    const { alice, h } = await world({ quota: 1000, maxNodes: 50 })
    const state = (await alice.m('Quota/get', { accountId: alice.acc, ids: [] })).state
    await h.deliver('From: a@example.org\r\nTo: alice@example.com\r\nSubject: s\r\n\r\nbody\r\n')
    const r = await alice.m('Quota/changes', { accountId: alice.acc, sinceState: state })
    assert.ok(!r.updated.includes('filenodes'))
  })

  it('QU14 finds both objects with a FileNode type filter', async () => {
    const { alice } = await world({ quota: 1000, maxNodes: 50 })
    const q = await alice.m('Quota/query', { accountId: alice.acc, filter: { type: 'FileNode' } })
    assert.deepEqual(q.ids.toSorted(), ['filenodes', 'storage'])
  })

  it('QU15 charges a sharee upload to the owner', async () => {
    const { alice, bob } = await world({ quota: 1000 })
    const d = await alice.dir('d')
    await alice.share(d, bob, WRITE)
    const blobId = await bob.upload('x'.repeat(100), 'text/plain', alice.acc)
    await bob.set({ create: { n: { '@type': 'File', parentId: d, name: 'f', blobId } } }, alice.acc)
    assert.equal((await objects(alice)).storage.used, 100)
    assert.equal((await objects(bob)).storage.used, 0)
  })
})
