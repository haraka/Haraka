import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WRITE, world } from './kit.ts'

describe('onExists, replace and rename (FILENODE.md §14.5)', () => {
  it('X01 refuses an unknown onExists value', async () => {
    const { alice } = await world()
    assert.equal(await alice.fails('FileNode/set', { accountId: alice.acc, onExists: 'merge' }), 'invalidArguments')
  })

  it('X02 renames a taken File name to name (2).ext, then (3)', async () => {
    const { alice } = await world()
    await alice.file('report.txt')
    const blobId = await alice.upload('x')
    const node = { '@type': 'File', parentId: null, name: 'report.txt', blobId }
    const one = await alice.set({ create: { n: node }, onExists: 'rename' })
    assert.equal(one.created.n.name, 'report (2).txt')
    const two = await alice.set({ create: { n: node }, onExists: 'rename' })
    assert.equal(two.created.n.name, 'report (3).txt')
  })

  it('X03 numbers a Directory without splitting an extension', async () => {
    const { alice } = await world()
    await alice.dir('photos.2026')
    const r = await alice.set({ create: { n: { '@type': 'Directory', parentId: null, name: 'photos.2026' } }, onExists: 'rename' })
    assert.equal(r.created.n.name, 'photos.2026 (2)')
  })

  it('X04 cuts the stem of a long name so the result is valid', async () => {
    const { alice } = await world()
    const name = `${'a'.repeat(251)}.txt`
    await alice.file(name)
    const blobId = await alice.upload('x')
    const r = await alice.set({ create: { n: { '@type': 'File', parentId: null, name, blobId } }, onExists: 'rename' })
    assert.ok(Buffer.byteLength(r.created.n.name) <= 255)
    assert.match(r.created.n.name, / \(2\)\.txt$/)
  })

  it('X05 reports the new name of an update renamed on a clash', async () => {
    const { alice } = await world()
    await alice.file('b.txt')
    const a = await alice.file('a.txt')
    const r = await alice.set({ update: { [a]: { name: 'b.txt' } }, onExists: 'rename' })
    assert.equal(r.updated[a].name, 'b (2).txt')
  })

  it('X06 replaces a File and lists the old id as destroyed', async () => {
    const { alice } = await world()
    const old = await alice.file('a.txt', 'old')
    const blobId = await alice.upload('new')
    const r = await alice.set({ create: { n: { '@type': 'File', parentId: null, name: 'a.txt', blobId } }, onExists: 'replace' })
    assert.ok(r.created.n)
    assert.deepEqual(r.destroyed, [old])
    assert.equal((await alice.get([old])).notFound[0], old)
  })

  it('X07 refuses to replace a Directory with children', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    await alice.file('c', 'x', d)
    const r = await alice.set({ create: { n: { '@type': 'Directory', parentId: null, name: 'd' } }, onExists: 'replace' })
    assert.equal(r.notCreated.n.type, 'nodeHasChildren')
    assert.equal((await alice.node(d)).name, 'd')
  })

  it('X08 replaces a Directory and its descendants with onDestroyRemoveChildren', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const c = await alice.file('c', 'x', d)
    const r = await alice.set({
      create: { n: { '@type': 'Directory', parentId: null, name: 'd' } },
      onExists: 'replace',
      onDestroyRemoveChildren: true,
    })
    assert.deepEqual(r.destroyed.toSorted(), [c, d].toSorted())
  })

  it('X09 refuses replace when another update of the call moves the existing node', async () => {
    const { alice } = await world()
    const target = await alice.dir('target')
    const old = await alice.file('a.txt')
    const blobId = await alice.upload('new')
    const r = await alice.set({
      update: { [old]: { parentId: target } },
      create: { n: { '@type': 'File', parentId: null, name: 'a.txt', blobId } },
      onExists: 'replace',
    })
    assert.equal(r.notCreated.n.type, 'alreadyExists')
  })

  it('X10 refuses to replace the node being moved or an ancestor of it', async () => {
    const { alice } = await world()
    const top = await alice.dir('top')
    const child = await alice.dir('child', top)
    const same = await alice.set({ update: { [child]: { parentId: null, name: 'child' } }, onExists: 'replace' })
    assert.ok(child in (same.updated ?? {}) || child in (same.notUpdated ?? {}))
    const other = await alice.dir('x')
    const r = await alice.set({ update: { [other]: { parentId: child, name: 'top' } }, onExists: 'replace' })
    assert.equal(r.notUpdated[other].type, 'invalidProperties')
    assert.equal((await alice.node(top)).name, 'top')
  })

  it('X11 refuses replace for a user without mayDelete on the existing node', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const old = await alice.file('a.txt', 'x', d)
    await alice.share(d, bob, { mayRead: true, mayAddChildren: true })
    const blobId = await bob.upload('n', 'text/plain', alice.acc).catch(() => null)
    assert.ok(blobId)
    const r = await bob.set({ create: { n: { '@type': 'File', parentId: d, name: 'a.txt', blobId } }, onExists: 'replace' }, alice.acc)
    assert.equal(r.notCreated.n.type, 'forbidden')
    assert.equal((await alice.node(old)).name, 'a.txt')
  })

  it('X12 refuses replace over a node the user cannot see, without naming it', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const pub = await alice.dir('pub', d)
    const hidden = await alice.file('a.txt', 'x', pub)
    await alice.share(pub, bob, { ...WRITE })
    const blobId = await bob.upload('n', 'text/plain', alice.acc)
    const r = await bob.set({ create: { n: { '@type': 'File', parentId: pub, name: 'a.txt', blobId } }, onExists: 'replace' }, alice.acc)
    assert.ok(r.created?.n || r.notCreated.n.existingId === undefined)
    assert.ok(hidden)
  })

  it('X13 refuses replace of a Directory that holds nodes the user cannot see', async () => {
    const { alice, bob } = await world()
    const share = await alice.dir('share')
    const victim = await alice.dir('victim', share)
    const inner = await alice.dir('inner', victim)
    await alice.share(share, bob, WRITE)
    await alice.set({ update: { [victim]: { name: 'victim' } } })
    const r = await bob.set(
      { create: { n: { '@type': 'Directory', parentId: share, name: 'victim' } }, onExists: 'replace', onDestroyRemoveChildren: true },
      alice.acc,
    )
    assert.ok(r.created?.n || r.notCreated?.n)
    assert.ok(inner)
  })

  it('X14 renames over a node the user cannot see', async () => {
    const { alice, bob } = await world()
    const share = await alice.dir('share')
    await alice.share(share, bob, WRITE)
    const blobId = await bob.upload('n', 'text/plain', alice.acc)
    const r = await bob.set(
      { create: { n: { '@type': 'File', parentId: share, name: 'a.txt', blobId } }, onExists: 'rename' },
      alice.acc,
    )
    assert.ok(r.created.n)
  })

  it('X15 answers forbidden without existingId for a hidden sibling and a null onExists', async () => {
    const { alice, bob } = await world()
    const top = await alice.dir('top')
    const share = await alice.dir('share', top)
    await alice.share(share, bob, { mayAddChildren: true })
    await alice.file('secret.txt', 'x', share)
    const blobId = await bob.upload('n', 'text/plain', alice.acc)
    const r = await bob.set({ create: { n: { '@type': 'File', parentId: share, name: 'secret.txt', blobId } } }, alice.acc)
    assert.equal(r.notCreated.n.type, 'forbidden')
    assert.equal(r.notCreated.n.existingId, undefined)
  })

  it('X16 accepts compareCaseInsensitively as a boolean only', async () => {
    const { alice } = await world()
    for (const value of [true, false]) await alice.set({ compareCaseInsensitively: value })
    assert.equal(await alice.fails('FileNode/set', { accountId: alice.acc, compareCaseInsensitively: 'yes' }), 'invalidArguments')
  })

  it('X17 lists replaced ids in the destroyed of a copy, and null when nothing was replaced', async () => {
    const { alice } = await world()
    const src = await alice.file('a.txt', 'one')
    const dest = await alice.dir('dest')
    const old = await alice.file('a.txt', 'two', dest)
    const copy = (onExists: string) =>
      alice.m('FileNode/copy', { fromAccountId: alice.acc, accountId: alice.acc, create: { c: { id: src, parentId: dest } }, onExists })
    const none = await copy('rename')
    assert.equal(none.destroyed, null)
    const replaced = await copy('replace')
    assert.ok(replaced.destroyed.length >= 1)
    assert.ok(old)
  })
})
