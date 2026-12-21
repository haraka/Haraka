import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MAX_SUBTREE_NODES } from '#files'
import type { Json } from '../support.ts'
import { READ, WRITE, type Who, world } from './kit.ts'

const copy = (
  who: Who,
  create: Json,
  more: Record<string, unknown> = {},
  from: string = who.acc,
  to: string = who.acc,
) => who.m('FileNode/copy', { fromAccountId: from, accountId: to, create, ...more })

describe('FileNode copy (FILENODE.md §14.8)', () => {
  it('P01 copies a File inside one account with a new id, the same dates and bytes', async () => {
    const { alice } = await world()
    const src = await alice.file('a.txt', 'bytes', null, {
      created: '2026-01-01T00:00:00Z',
      modified: '2026-02-02T00:00:00Z',
    })
    const d = await alice.dir('d')
    const r = await copy(alice, { c: { id: src, parentId: d } })
    const made = await alice.node(r.created.c.id)
    const orig = await alice.node(src)
    assert.notEqual(made.id, src)
    assert.deepEqual(
      [made.created, made.modified, made.accessed, made.blobId],
      [orig.created, orig.modified, orig.accessed, orig.blobId],
    )
    assert.notEqual(made.changed, undefined)
    assert.equal(made.shareWith, undefined)
  })

  it('P02 copies a Directory with three levels, answering only the top node', async () => {
    const { alice } = await world()
    const top = await alice.dir('top')
    const mid = await alice.dir('mid', top)
    const leaf = await alice.dir('leaf', mid)
    await alice.file('f', 'x', leaf)
    const dest = await alice.dir('dest')
    const r = await copy(alice, { c: { id: top, parentId: dest } })
    assert.equal(Object.keys(r.created).length, 1)
    const all = await alice.names({ filter: { ancestorId: r.created.c.id } })
    assert.deepEqual(all.toSorted(), ['f', 'leaf', 'mid'])
  })

  it('P03 refuses a copy of a Directory into itself or a descendant', async () => {
    const { alice } = await world()
    const a = await alice.dir('a')
    const b = await alice.dir('b', a)
    const r = await copy(alice, { x: { id: a, parentId: a }, y: { id: a, parentId: b } })
    for (const k of ['x', 'y']) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
    assert.equal((await alice.query({ filter: { nodeType: 'Directory' } })).ids.length, 3)
  })

  it('P04 applies the overrides name, parentId and modified', async () => {
    const { alice } = await world()
    const src = await alice.file('a.txt')
    const d = await alice.dir('d')
    const r = await copy(alice, { c: { id: src, parentId: d, name: 'b.txt', modified: '2020-05-05T00:00:00Z' } })
    const n = await alice.node(r.created.c.id)
    assert.deepEqual([n.name, n.parentId, n.modified], ['b.txt', d, '2020-05-05T00:00:00Z'])
  })

  it('P05 refuses overrides of blobId, size, role, shareWith and @type', async () => {
    const { alice } = await world()
    const src = await alice.file('a')
    const create = Object.fromEntries(
      [
        ['blobId', 'B'],
        ['size', 1],
        ['role', 'trash'],
        ['shareWith', {}],
        ['@type', 'File'],
      ].map(([k, v], i) => [`c${i}`, { id: src, parentId: null, name: `n${i}`, [k as string]: v }]),
    )
    const r = await copy(alice, create)
    for (const k of Object.keys(create)) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
  })

  it('P06 needs a parentId', async () => {
    const { alice } = await world()
    const src = await alice.file('a')
    const r = await copy(alice, { c: { id: src } })
    assert.deepEqual(r.notCreated.c.properties, ['parentId'])
  })

  it('P07 copies a shared File into the user own account and charges only the user', async () => {
    const { alice, bob } = await world({ quota: 10_000 })
    const d = await alice.dir('d')
    const f = await alice.file('f', 'x'.repeat(100), d)
    await alice.share(d, bob, READ)
    const used = async (who: Who) =>
      (await who.m('Quota/get', { accountId: who.acc, ids: ['storage'] })).list[0]?.used ?? 0
    const [a0, b0] = [await used(alice), await used(bob)]
    const r = await copy(bob, { c: { id: f, parentId: null } }, {}, alice.acc, bob.acc)
    assert.ok(r.created.c, JSON.stringify(r))
    assert.equal((await bob.node(r.created.c.id, ['size'])).size, 100)
    assert.equal((await used(bob)) - b0, 100)
    assert.equal(await used(alice), a0)
  })

  it('P08 refuses a copy without mayRead on the source', async () => {
    const { alice, bob } = await world()
    const top = await alice.dir('top')
    const f = await alice.file('f', 'x', top)
    const hidden = await alice.dir('hidden', top)
    await alice.share(hidden, bob, { mayAddChildren: true })
    const r = await copy(bob, { c: { id: f, parentId: null } }, {}, alice.acc, bob.acc)
    assert.ok(['forbidden', 'notFound'].includes(r.notCreated.c.type), r.notCreated.c.type)
  })

  it('P09 refuses a copy without mayAddChildren, and to the top level of another user account', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const f = await alice.file('f')
    await alice.share(d, bob, READ)
    const r = await copy(bob, { c: { id: f, parentId: null } }, {}, bob.acc, alice.acc)
    assert.equal(r.notCreated.c.type, 'notFound')
    const own = await bob.file('mine')
    const into = await copy(bob, { c: { id: own, parentId: d } }, {}, bob.acc, alice.acc)
    assert.equal(into.notCreated.c.type, 'forbidden')
    const top = await copy(bob, { c: { id: own, parentId: null } }, {}, bob.acc, alice.acc)
    assert.equal(top.notCreated.c.type, 'forbidden')
  })

  it('P10 answers notFound for a source the user cannot see', async () => {
    const { alice, bob } = await world()
    const f = await alice.file('f')
    const r = await copy(bob, { c: { id: f, parentId: null } })
    assert.equal(r.notCreated.c.type, 'notFound')
  })

  it('P11 gives the copy no role and the default subscription', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const r = await copy(alice, { c: { id: d, parentId: null, name: 'd2' } })
    assert.deepEqual([r.created.c.role, r.created.c.isSubscribed], [null, true])
  })

  it('P12 handles a taken name by onExists null, rename and replace', async () => {
    const { alice } = await world()
    const src = await alice.file('a.txt', 'one')
    const dest = await alice.dir('dest')
    const old = await alice.file('a.txt', 'two', dest)
    const none = await copy(alice, { c: { id: src, parentId: dest } })
    assert.equal(none.notCreated.c.type, 'alreadyExists')
    const renamed = await copy(alice, { c: { id: src, parentId: dest } }, { onExists: 'rename' })
    assert.equal(renamed.created.c.name, 'a (2).txt')
    const replaced = await copy(alice, { c: { id: src, parentId: dest } }, { onExists: 'replace' })
    assert.deepEqual(replaced.destroyed, [old])
  })

  it('P13 destroys the original after the copy and answers twice with the call id', async () => {
    const { alice } = await world()
    const top = await alice.dir('top')
    const child = await alice.file('f', 'x', top)
    const dest = await alice.dir('dest')
    const responses = await alice.call([
      [
        'FileNode/copy',
        {
          fromAccountId: alice.acc,
          accountId: alice.acc,
          create: { c: { id: top, parentId: dest } },
          onSuccessDestroyOriginal: true,
        },
        'k',
      ],
    ])
    assert.deepEqual(
      responses.map((r) => [r[0], r[2]]),
      [
        ['FileNode/copy', 'k'],
        ['FileNode/set', 'k'],
      ],
    )
    assert.deepEqual(responses[1]?.[1].destroyed.toSorted(), [child, top].toSorted())
  })

  it('P14 reports forbidden in the implicit set when the user may not delete the source', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const f = await alice.file('f', 'x', d)
    await alice.share(d, bob, { mayRead: true })
    const responses = await bob.call([
      [
        'FileNode/copy',
        {
          fromAccountId: alice.acc,
          accountId: bob.acc,
          create: { c: { id: f, parentId: null } },
          onSuccessDestroyOriginal: true,
        },
        'k',
      ],
    ])
    assert.ok(responses[0]?.[1].created.c)
    assert.equal(responses[1]?.[1].notDestroyed[f].type, 'forbidden')
  })

  it('P15 keeps the copy when destroyFromIfInState is stale', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const responses = await alice.call([
      [
        'FileNode/copy',
        {
          fromAccountId: alice.acc,
          accountId: alice.acc,
          create: { c: { id: f, parentId: null, name: 'g' } },
          onSuccessDestroyOriginal: true,
          destroyFromIfInState: 'f0',
        },
        'k',
      ],
    ])
    assert.ok(responses[0]?.[1].created.c)
    assert.deepEqual([responses[1]?.[0], responses[1]?.[1].type], ['error', 'stateMismatch'])
  })

  it('P16 refuses a subtree over the store limit and creates nothing', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    await alice.fill(d, MAX_SUBTREE_NODES)
    const before = await alice.state()
    const r = await copy(alice, { c: { id: d, parentId: null, name: 'd2' } })
    assert.equal(r.notCreated.c.type, 'forbidden')
    assert.equal(await alice.state(), before)
  })

  it('P17 refuses a copy over the quota without a partial subtree', async () => {
    const { alice } = await world({ quota: 250 })
    const d = await alice.dir('d')
    await alice.file('a', 'x'.repeat(100), d)
    await alice.file('b', 'x'.repeat(100), d)
    const before = (await alice.query({ calculateTotal: true })).total
    const r = await copy(alice, { c: { id: d, parentId: null, name: 'd2' } })
    assert.equal(r.notCreated.c.type, 'overQuota')
    assert.equal((await alice.query({ calculateTotal: true })).total, before)
  })

  it('P18 refuses stale ifFromInState and ifInState', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    for (const stale of [{ ifFromInState: 'f0' }, { ifInState: 'f0' }]) {
      const type = await alice.fails('FileNode/copy', {
        fromAccountId: alice.acc,
        accountId: alice.acc,
        create: { c: { id: f, parentId: null, name: 'g' } },
        ...stale,
      })
      assert.equal(type, 'stateMismatch')
    }
    assert.equal((await alice.query({ calculateTotal: true })).total, 2)
  })

  it('P19 answers fromAccountNotFound for an unknown source account', async () => {
    const { alice } = await world()
    const type = await alice.fails('FileNode/copy', { fromAccountId: 'acc-nobody', accountId: alice.acc, create: {} })
    assert.equal(type, 'fromAccountNotFound')
  })

  it('P20 keeps the copy downloadable after the source is destroyed', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'still here')
    const r = await copy(alice, { c: { id: f, parentId: null, name: 'g' } })
    await alice.set({ destroy: [f] })
    const blobId = (await alice.node(r.created.c.id)).blobId
    assert.equal(await alice.body(await alice.download(blobId)), 'still here')
    assert.ok(WRITE)
  })
})
