import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MAX_SUBTREE_NODES } from '#files'
import type { Json } from '../support.ts'
import { WRITE, world } from './kit.ts'

describe('FileNode destroy (FILENODE.md §14.6)', () => {
  it('D01 destroys a File', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const r = await alice.set({ destroy: [f] })
    assert.deepEqual(r.destroyed, [f])
    assert.deepEqual((await alice.get([f])).notFound, [f])
  })

  it('D02 refuses a Directory with children', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    await alice.file('c', 'x', d)
    const r = await alice.set({ destroy: [d] })
    assert.equal(r.notDestroyed[d].type, 'nodeHasChildren')
  })

  it('D03 destroys a Directory and all its children in one call', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const a = await alice.file('a', 'x', d)
    const b = await alice.file('b', 'x', d)
    const r = await alice.set({ destroy: [d, a, b] })
    assert.equal(r.notDestroyed, null)
    assert.deepEqual(r.destroyed.toSorted(), [a, b, d].toSorted())
  })

  it('D04 refuses a Directory when one child stays', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const a = await alice.file('a', 'x', d)
    await alice.file('b', 'x', d)
    const r = await alice.set({ destroy: [d, a] })
    assert.equal(r.notDestroyed[d].type, 'nodeHasChildren')
    assert.deepEqual(r.destroyed, [a])
  })

  it('D05 destroys a Directory whose only child moves out in the same call', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const c = await alice.file('c', 'x', d)
    const r = await alice.set({ destroy: [d], update: { [c]: { parentId: null } } })
    assert.deepEqual(r.destroyed, [d])
    assert.ok(c in r.updated)
  })

  it('D06 lists every descendant with onDestroyRemoveChildren', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const sub = await alice.dir('sub', d)
    const f = await alice.file('f', 'x', sub)
    const r = await alice.set({ destroy: [d], onDestroyRemoveChildren: true })
    assert.deepEqual(r.destroyed.toSorted(), [d, f, sub].toSorted())
  })

  it('D07 refuses a subtree over the store limit and removes nothing', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    await alice.fill(d, MAX_SUBTREE_NODES)
    const r = await alice.set({ destroy: [d], onDestroyRemoveChildren: true })
    assert.equal(r.notDestroyed[d].type, 'forbidden')
    assert.equal((await alice.node(d))?.name, 'd')
  })

  it('D08 reports unknown and hidden ids as notFound', async () => {
    const { alice, bob } = await world()
    const secret = await alice.dir('secret')
    const r = await bob.set({ destroy: ['Fnone', secret] })
    assert.equal(r.notDestroyed.Fnone.type, 'notFound')
    const hidden = await bob.set({ destroy: [secret] }, alice.acc).catch(() => null)
    assert.ok(hidden === null || hidden.notDestroyed[secret].type === 'notFound')
  })

  it('D09 answers a repeated id once', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const r = await alice.set({ destroy: [f, f] })
    assert.deepEqual(r.destroyed, [f])
  })

  it('D10 keeps the bytes for another file with the same content', async () => {
    const { alice } = await world()
    const a = await alice.file('a', 'same bytes')
    const b = await alice.file('b', 'same bytes')
    await alice.set({ destroy: [a] })
    const blobId = (await alice.node(b)).blobId
    assert.equal(await alice.body(await alice.download(blobId)), 'same bytes')
  })
})

describe('FileNode Trash and roles (FILENODE.md §14.7)', () => {
  it('T01 has a Trash Directory with the trash role in a fresh account', async () => {
    const { alice } = await world()
    const q = await alice.query({ filter: { role: 'trash' } })
    assert.equal(q.ids.length, 1)
    const t = await alice.node(q.ids[0])
    assert.deepEqual([t.name, t.role, t.parentId, t.myRights.mayShare], ['Trash', 'trash', null, true])
  })

  it('T02 cannot rename, move or destroy the Trash', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const d = await alice.dir('d')
    for (const patch of [{ name: 'Bin' }, { parentId: d }]) {
      const r = await alice.set({ update: { [t]: patch } })
      assert.equal(r.notUpdated[t].type, 'forbidden', JSON.stringify(patch))
    }
    assert.equal((await alice.set({ destroy: [t] })).notDestroyed[t].type, 'forbidden')
  })

  it('T03 cannot set or clear a role', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const d = await alice.dir('d')
    for (const [id, role] of [
      [d, 'trash'],
      [d, 'documents'],
      [t, null],
    ] as const) {
      const r = await alice.set({ update: { [id]: { role } } })
      assert.equal(r.notUpdated[id].type, 'forbidden', String(role))
    }
  })

  it('T04 names an unknown role', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const r = await alice.set({ update: { [d]: { role: 'no-such-role' } } })
    assert.deepEqual(r.notUpdated[d].properties, ['role'])
  })

  it('T05 cannot share the Trash', async () => {
    const { alice, bob } = await world()
    const t = await alice.trash()
    const r = await alice.set({ update: { [t]: { [`shareWith/${bob.pid}`]: { mayRead: true } } } })
    assert.equal(r.notUpdated[t].type, 'forbidden')
  })

  it('T06 records where a node came from when it moves into the Trash', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const d = await alice.dir('d')
    const f = await alice.file('f.txt', 'x', d)
    const before = await alice.node(f)
    await alice.set({ update: { [f]: { parentId: t } }, onExists: 'rename' })
    const n = await alice.node(f, ['parentId', 'modified', 'harakamail.com:trashedFrom'])
    assert.equal(n.parentId, t)
    assert.equal(n.modified, before.modified)
    assert.deepEqual([n['harakamail.com:trashedFrom'].parentId, n['harakamail.com:trashedFrom'].name], [d, 'f.txt'])
    assert.match(n['harakamail.com:trashedFrom'].at, /Z$/)
  })

  it('T07 refuses a second node of the same name in the Trash without onExists', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const a = await alice.file('f.txt')
    const d = await alice.dir('d')
    const b = await alice.file('f.txt', 'y', d)
    await alice.set({ update: { [a]: { parentId: t } } })
    const r = await alice.set({ update: { [b]: { parentId: t } } })
    assert.equal(r.notUpdated[b].type, 'alreadyExists')
  })

  it('T08 clears trashedFrom when a node moves out', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const f = await alice.file('f.txt')
    await alice.set({ update: { [f]: { parentId: t } } })
    await alice.set({ update: { [f]: { parentId: null } }, onExists: 'rename' })
    assert.equal((await alice.node(f, ['harakamail.com:trashedFrom']))['harakamail.com:trashedFrom'], null)
  })

  it('T09 keeps naming a destroyed old parent, refuses a move there and allows the top level', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const d = await alice.dir('d')
    const f = await alice.file('f.txt', 'x', d)
    await alice.set({ update: { [f]: { parentId: t } } })
    await alice.set({ destroy: [d] })
    const from = (await alice.node(f, ['harakamail.com:trashedFrom']))['harakamail.com:trashedFrom']
    assert.equal(from.parentId, d)
    const r = await alice.set({ update: { [f]: { parentId: d } } })
    assert.equal(r.notUpdated[f].type, 'invalidProperties')
    const top = await alice.set({ update: { [f]: { parentId: null } } })
    assert.ok(f in top.updated)
  })

  it('T10 leaves trashedFrom out of /set responses and of get without a properties list', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const f = await alice.file('f.txt')
    const r = await alice.set({ update: { [f]: { parentId: t } } })
    assert.equal(r.updated[f]?.['harakamail.com:trashedFrom'], undefined)
    assert.equal((await alice.node(f))['harakamail.com:trashedFrom'], undefined)
  })

  it('T11 purges a Trash child for good, and the bytes stay until the store collects them', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const f = await alice.file('f.txt', 'bytes')
    await alice.set({ update: { [f]: { parentId: t } } })
    const r = await alice.set({ destroy: [f], onDestroyRemoveChildren: true })
    assert.deepEqual(r.destroyed, [f])
  })

  it('T12 empties the Trash by query and destroy, keeping the Trash and freeing quota', async () => {
    const { alice } = await world({ quota: 1000 })
    const t = await alice.trash()
    const a = await alice.file('a', 'x'.repeat(100))
    const b = await alice.file('b', 'y'.repeat(100))
    await alice.set({ update: { [a]: { parentId: t }, [b]: { parentId: t } } })
    const used = async () => (await alice.m('Quota/get', { accountId: alice.acc, ids: ['storage'] })).list[0].used
    const before = await used()
    const q = await alice.query({ filter: { parentId: t } })
    await alice.set({ destroy: q.ids, onDestroyRemoveChildren: true })
    assert.equal((await alice.query({ filter: { role: 'trash' } })).ids.length, 1)
    assert.equal(before - (await used()), 200)
  })

  it('T13 purges old Trash children by the retention sweep and reports them as destroyed', async () => {
    const clock = { now: Date.parse('2026-12-21T00:00:00Z') }
    const { alice, h } = await world({ now: () => clock.now, files: { trashKeep: 86_400_000 } })
    const t = await alice.trash()
    const old = await alice.file('old')
    const fresh = await alice.file('fresh')
    await alice.set({ update: { [old]: { parentId: t } } })
    const since = await alice.state()
    clock.now += 2 * 86_400_000
    await alice.set({ update: { [fresh]: { parentId: t } } })
    await h.sweepFiles(alice.principal.accountId)
    const changes = await alice.m('FileNode/changes', { accountId: alice.acc, sinceState: since })
    assert.ok(changes.destroyed.includes(old))
    assert.equal((await alice.node(fresh)).name, 'fresh')
  })

  it('T14 counts Trash content in the quota', async () => {
    const { alice } = await world({ quota: 1000 })
    const t = await alice.trash()
    const f = await alice.file('f', 'x'.repeat(50))
    await alice.set({ update: { [f]: { parentId: t } } })
    const q = await alice.m('Quota/get', { accountId: alice.acc, ids: ['storage'] })
    assert.equal(q.list[0].used, 50)
  })

  it('T15 lets a sharee destroy into the owner Trash but not move there', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const f = await alice.file('f.txt', 'x', d)
    await alice.share(d, bob, WRITE)
    const t = await alice.trash()
    const moved = await bob.set({ update: { [f]: { parentId: t } } }, alice.acc)
    // the owner's Trash is not discoverable to the sharee, so it is no parent to name
    assert.deepEqual(moved.notUpdated[f].properties, ['parentId'])
    const r: Json = await bob.set({ destroy: [f] }, alice.acc)
    assert.deepEqual(r.destroyed, [f])
    assert.equal((await alice.node(f)).parentId, t)
  })

  it('moves a File to the Trash for the owner and permanently destroys inside the Trash', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const f = await alice.file('f.txt')
    await alice.set({ update: { [f]: { parentId: t } } })
    assert.equal((await alice.set({ destroy: [f] })).destroyed[0], f)
    assert.equal((await alice.get([f])).notFound[0], f)
  })

  it('shows a sharee delete as a move into the Trash in the owner changes', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const f = await alice.file('f.txt', 'x', d)
    await alice.share(d, bob, WRITE)
    const since = await alice.state()
    await bob.set({ destroy: [f] }, alice.acc)
    const changes = await alice.m('FileNode/changes', { accountId: alice.acc, sinceState: since })
    assert.deepEqual([changes.updated, changes.destroyed], [[f], []])
  })

  it('restores a node to its original folder through the vendor property', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const d = await alice.dir('d')
    const f = await alice.file('f.txt', 'x', d)
    await alice.set({ update: { [f]: { parentId: t } } })
    const r = await alice.set({ update: { [f]: { 'harakamail.com:trashedFrom': null } } })
    assert.deepEqual([r.updated[f].parentId, r.updated[f].name], [d, 'f.txt'])
    assert.equal(r.updated[f]['harakamail.com:restoredToTopLevel'], undefined)
    assert.equal((await alice.node(f)).parentId, d)
  })

  it('restores to the top level when the folder is gone and says so', async () => {
    const { alice } = await world()
    const t = await alice.trash()
    const d = await alice.dir('d')
    const f = await alice.file('f.txt', 'x', d)
    await alice.set({ update: { [f]: { parentId: t } } })
    await alice.set({ destroy: [d] })
    const r = await alice.set({ update: { [f]: { 'harakamail.com:trashedFrom': null } } })
    assert.equal(r.updated[f].parentId, null)
    assert.equal(r.updated[f]['harakamail.com:restoredToTopLevel'], true)
  })
})
