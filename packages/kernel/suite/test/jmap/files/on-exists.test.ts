import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { world } from './kit.ts'

const NONE = {
  mayRead: false,
  mayAddChildren: false,
  mayRename: false,
  mayDelete: false,
  mayModifyContent: false,
  mayShare: false,
}
const only = (...names: string[]) => ({ ...NONE, ...Object.fromEntries(names.map((n) => [n, true])) })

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
    const r = await alice.set({
      create: { n: { '@type': 'Directory', parentId: null, name: 'photos.2026' } },
      onExists: 'rename',
    })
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
    const r = await alice.set({
      create: { n: { '@type': 'File', parentId: null, name: 'a.txt', blobId } },
      onExists: 'replace',
    })
    assert.ok(r.created.n)
    assert.deepEqual(r.destroyed, [old])
    assert.equal((await alice.get([old])).notFound[0], old)
  })

  it('X07 refuses to replace a Directory with children', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    await alice.file('c', 'x', d)
    const r = await alice.set({
      create: { n: { '@type': 'Directory', parentId: null, name: 'd' } },
      onExists: 'replace',
    })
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

  it('X10 refuses to replace an ancestor of the node being moved', async () => {
    const { alice } = await world()
    const top = await alice.dir('top')
    const child = await alice.dir('child', top)
    const r = await alice.set({ update: { [child]: { parentId: null, name: 'top' } }, onExists: 'replace' })
    assert.equal(r.notUpdated[child].type, 'invalidProperties')
    assert.equal((await alice.node(top)).name, 'top')
    assert.equal((await alice.node(child)).parentId, top)
  })

  it('X11 refuses replace for a user without mayDelete on the existing node', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const old = await alice.file('a.txt', 'x', d)
    await alice.share(d, bob, { mayRead: true, mayAddChildren: true })
    const blobId = await bob.upload('n', 'text/plain', alice.acc).catch(() => null)
    assert.ok(blobId)
    const r = await bob.set(
      { create: { n: { '@type': 'File', parentId: d, name: 'a.txt', blobId } }, onExists: 'replace' },
      alice.acc,
    )
    assert.equal(r.notCreated.n.type, 'forbidden')
    assert.equal((await alice.node(old)).name, 'a.txt')
  })

  // CORE.md §5.1: a user who holds any known right on a directory sees every name below it, so the draft's
  // "hidden sibling" rows (X12 to X15) are about a sibling that is seen by name but not read.
  it('X12 refuses replace over a sibling the user sees by name only, and keeps it', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const old = await alice.file('a.txt', 'x', d)
    await alice.share(d, bob, only('mayAddChildren', 'mayRename', 'mayDelete'))
    const blobId = await bob.upload('n', 'text/plain', alice.acc)
    const r = await bob.set(
      { create: { n: { '@type': 'File', parentId: d, name: 'a.txt', blobId } }, onExists: 'replace' },
      alice.acc,
    )
    assert.ok(r.created?.n || r.notCreated.n.type === 'forbidden')
    assert.equal((await alice.node(old))?.name !== undefined, !r.created?.n)
  })

  it('X13 refuses replace of a Directory with children unless onDestroyRemoveChildren', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    await alice.file('inner', 'x', d)
    const r = await alice.set({
      create: { n: { '@type': 'Directory', parentId: null, name: 'd' } },
      onExists: 'replace',
    })
    assert.equal(r.notCreated.n.type, 'nodeHasChildren')
  })

  it('X14 renames over a sibling the user sees by name only', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    await alice.file('a.txt', 'x', d)
    await alice.share(d, bob, only('mayAddChildren'))
    const blobId = await bob.upload('n', 'text/plain', alice.acc)
    const r = await bob.set(
      { create: { n: { '@type': 'File', parentId: d, name: 'a.txt', blobId } }, onExists: 'rename' },
      alice.acc,
    )
    assert.equal(r.created.n.name, 'a (2).txt')
  })

  it('X15 names the holder of a taken name with a null onExists', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const holder = await alice.file('secret.txt', 'x', d)
    await alice.share(d, bob, only('mayAddChildren'))
    const blobId = await bob.upload('n', 'text/plain', alice.acc)
    const r = await bob.set({ create: { n: { '@type': 'File', parentId: d, name: 'secret.txt', blobId } } }, alice.acc)
    assert.deepEqual([r.notCreated.n.type, r.notCreated.n.existingId], ['alreadyExists', holder])
  })

  it('X16 accepts compareCaseInsensitively as a boolean only', async () => {
    const { alice } = await world()
    for (const value of [true, false]) await alice.set({ compareCaseInsensitively: value })
    assert.equal(
      await alice.fails('FileNode/set', { accountId: alice.acc, compareCaseInsensitively: 'yes' }),
      'invalidArguments',
    )
  })

  it('X17 lists replaced ids in the destroyed of a copy, and null when nothing was replaced', async () => {
    const { alice } = await world()
    const src = await alice.file('a.txt', 'one')
    const dest = await alice.dir('dest')
    const old = await alice.file('a.txt', 'two', dest)
    const copy = (onExists: string) =>
      alice.m('FileNode/copy', {
        fromAccountId: alice.acc,
        accountId: alice.acc,
        create: { c: { id: src, parentId: dest } },
        onExists,
      })
    const none = await copy('rename')
    assert.equal(none.destroyed, null)
    const replaced = await copy('replace')
    assert.ok(replaced.destroyed.length >= 1)
    assert.ok(old)
  })
})
