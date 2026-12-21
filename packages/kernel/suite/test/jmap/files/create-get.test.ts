import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Json } from '../support.ts'
import { ALL_RIGHTS, world } from './kit.ts'

const isoMs = (s: string) => Date.parse(s)

describe('FileNode create and get (FILENODE.md §14.2)', () => {
  it('C01 creates a top-level Directory with its server-set properties', async () => {
    const { alice } = await world()
    const r = await alice.set({ create: { d: { '@type': 'Directory', parentId: null, name: 'D' } } })
    const d = r.created.d
    assert.match(d.id, /^[A-Za-z0-9_-]+$/)
    for (const k of ['created', 'modified', 'accessed', 'changed']) assert.match(d[k], /^\d{4}-.*Z$/, k)
    assert.deepEqual([d.role, d.isSubscribed, d.shareWith], [null, true, null])
    assert.deepEqual(d.myRights, ALL_RIGHTS)
    assert.equal(d.name, undefined)
    assert.equal(d.parentId, undefined)
  })

  it('C02 creates a File from an upload and get agrees', async () => {
    const { alice } = await world()
    const blobId = await alice.upload('hello')
    const r = await alice.set({ create: { f: { '@type': 'File', parentId: null, name: 'a.txt', blobId } } })
    const f = r.created.f
    assert.equal(f.size, 5)
    assert.equal(f.executable, false)
    assert.equal(f.mediaType, 'application/octet-stream')
    const got = await alice.node(f.id)
    assert.deepEqual(
      [got.name, got.blobId, got.size, got.mediaType, got.executable, got['@type'], got.parentId],
      ['a.txt', blobId, 5, 'application/octet-stream', false, 'File', null],
    )
    for (const k of ['created', 'modified', 'accessed', 'changed']) assert.equal(got[k], f[k], k)
  })

  it('C03 creates a 0-byte File that downloads empty', async () => {
    const { alice } = await world()
    const blobId = await alice.upload('')
    const id = await alice.make({ '@type': 'File', parentId: null, name: 'empty', blobId })
    assert.equal((await alice.node(id)).size, 0)
    const res = await alice.download(blobId)
    assert.equal(res.status, 200)
    assert.equal((await res.arrayBuffer()).byteLength, 0)
  })

  it('C04 creates a child listed before its parent in the JSON', async () => {
    const { alice } = await world()
    const r = await alice.set({
      create: {
        child: { '@type': 'Directory', parentId: '#d', name: 'c' },
        d: { '@type': 'Directory', parentId: null, name: 'd' },
      },
    })
    assert.ok(r.created.child && r.created.d, JSON.stringify(r))
    assert.equal((await alice.node(r.created.child.id)).parentId, r.created.d.id)
  })

  it('C05 refuses a create without @type', async () => {
    const { alice } = await world()
    const r = await alice.set({ create: { x: { parentId: null, name: 'x' } } })
    assert.deepEqual(r.notCreated.x, {
      type: 'invalidProperties',
      description: r.notCreated.x.description,
      properties: ['@type'],
    })
  })

  it('C06 refuses SymLink and unknown types', async () => {
    const { alice } = await world()
    const r = await alice.set({
      create: {
        a: { '@type': 'SymLink', parentId: null, name: 'a' },
        b: { '@type': 'Foo', parentId: null, name: 'b' },
      },
    })
    for (const k of ['a', 'b']) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
  })

  it('C07 refuses a blobId on a Directory and ignores a null one', async () => {
    const { alice } = await world()
    const r = await alice.set({
      create: {
        a: { '@type': 'Directory', parentId: null, name: 'a', blobId: 'B' },
        b: { '@type': 'Directory', parentId: null, name: 'b', blobId: null },
      },
    })
    assert.equal(r.notCreated.a.type, 'invalidProperties')
    assert.ok(r.created.b)
  })

  it('C08 refuses role, shareWith and isSubscribed on a File', async () => {
    const { alice } = await world()
    const blobId = await alice.upload('x')
    const r = await alice.set({
      create: {
        a: { '@type': 'File', parentId: null, name: 'a', blobId, role: 'trash' },
        b: { '@type': 'File', parentId: null, name: 'b', blobId, shareWith: {} },
        c: { '@type': 'File', parentId: null, name: 'c', blobId, isSubscribed: true },
      },
    })
    for (const k of ['a', 'b', 'c']) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
  })

  it('C09 needs a blobId', async () => {
    const { alice } = await world()
    const r = await alice.set({
      create: {
        a: { '@type': 'File', parentId: null, name: 'a' },
        b: { '@type': 'File', parentId: null, name: 'b', blobId: null },
      },
    })
    for (const k of ['a', 'b']) assert.deepEqual(r.notCreated[k].properties, ['blobId'], k)
  })

  it("C10 reports a missing blob and another user's upload as blobNotFound", async () => {
    const { alice, bob } = await world()
    const theirs = await bob.upload('x')
    const r = await alice.set({
      create: {
        a: { '@type': 'File', parentId: null, name: 'a', blobId: 'Gnope' },
        b: { '@type': 'File', parentId: null, name: 'b', blobId: theirs },
      },
    })
    assert.deepEqual(r.notCreated.a.notFound, ['Gnope'])
    assert.equal(r.notCreated.b.type, 'blobNotFound')
    assert.deepEqual(r.notCreated.b.notFound, [theirs])
  })

  it('C11 accepts the size of the blob and refuses another', async () => {
    const { alice } = await world()
    const blobId = await alice.upload('four')
    const r = await alice.set({
      create: {
        a: { '@type': 'File', parentId: null, name: 'a', blobId, size: 4 },
        b: { '@type': 'File', parentId: null, name: 'b', blobId, size: 5 },
      },
    })
    assert.ok(r.created.a)
    assert.deepEqual(r.notCreated.b.properties, ['size'])
  })

  it('C12 checks the media type syntax', async () => {
    const { alice } = await world()
    const blobId = await alice.upload('x')
    const bad = ['text/plain; charset=utf-8', 'nonsense', '']
    const create = Object.fromEntries(
      ['text/plain', 'x-vendor/odd', ...bad].map((mediaType, i) => [
        `m${i}`,
        { '@type': 'File', parentId: null, name: `f${i}`, blobId, mediaType },
      ]),
    )
    const r = await alice.set({ create })
    assert.ok(r.created.m0 && r.created.m1)
    for (const k of ['m2', 'm3', 'm4']) assert.deepEqual(r.notCreated[k].properties, ['mediaType'], k)
  })

  it('C13 resets a null mediaType to the default on create and update', async () => {
    const { alice } = await world()
    const blobId = await alice.upload('x')
    const r = await alice.set({
      create: { f: { '@type': 'File', parentId: null, name: 'f', blobId, mediaType: null } },
    })
    assert.equal(r.created.f.mediaType, 'application/octet-stream')
    const id = await alice.make({ '@type': 'File', parentId: null, name: 'g', blobId, mediaType: 'text/plain' })
    await alice.set({ update: { [id]: { mediaType: null } } })
    assert.equal((await alice.node(id)).mediaType, 'application/octet-stream')
  })

  it('C14 needs a parentId', async () => {
    const { alice } = await world()
    const r = await alice.set({ create: { d: { '@type': 'Directory', name: 'd' } } })
    assert.deepEqual(r.notCreated.d.properties, ['parentId'])
  })

  it('C15 refuses a parent that is a File, unknown, or hidden from the user', async () => {
    const { alice, bob } = await world()
    const file = await alice.file('f')
    const dir = await alice.dir('private')
    const r = await alice.set({
      create: {
        a: { '@type': 'Directory', parentId: file, name: 'a' },
        b: { '@type': 'Directory', parentId: 'Fnone', name: 'b' },
      },
    })
    for (const k of ['a', 'b']) assert.deepEqual(r.notCreated[k].properties, ['parentId'], k)
    const hidden = await bob
      .set({ create: { c: { '@type': 'Directory', parentId: dir, name: 'c' } } }, alice.acc)
      .catch(() => null)
    assert.ok(hidden === null || hidden.notCreated?.c?.type === 'invalidProperties')
  })

  it('C16 refuses server-set properties on create', async () => {
    const { alice } = await world()
    const blobId = await alice.upload('x')
    const r = await alice.set({
      create: {
        a: { '@type': 'File', parentId: null, name: 'a', blobId, id: 'x' },
        b: { '@type': 'File', parentId: null, name: 'b', blobId, changed: '2026-01-01T00:00:00Z' },
        c: { '@type': 'Directory', parentId: null, name: 'c', myRights: {} },
        d: { '@type': 'Directory', parentId: null, name: 'd', size: 3 },
      },
    })
    for (const k of ['a', 'b', 'c', 'd']) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
  })

  it('C17 names an unknown property', async () => {
    const { alice } = await world()
    const r = await alice.set({ create: { d: { '@type': 'Directory', parentId: null, name: 'd', colour: 'red' } } })
    assert.deepEqual(r.notCreated.d.properties, ['colour'])
  })

  it('C18 refuses metadata and privateMetadata', async () => {
    const { alice } = await world()
    const r = await alice.set({
      create: {
        a: { '@type': 'Directory', parentId: null, name: 'a', metadata: {} },
        b: { '@type': 'Directory', parentId: null, name: 'b', privateMetadata: {} },
      },
    })
    for (const k of ['a', 'b']) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
  })

  it('C19 keeps client dates to the millisecond, takes null as now and refuses a malformed one', async () => {
    const { alice } = await world()
    const r = await alice.set({
      create: {
        a: { '@type': 'Directory', parentId: null, name: 'a', created: '2026-03-04T05:06:07.1239Z' },
        b: { '@type': 'Directory', parentId: null, name: 'b', modified: null },
        c: { '@type': 'Directory', parentId: null, name: 'c', accessed: 'yesterday' },
      },
    })
    assert.equal((await alice.node(r.created.a.id)).created, '2026-03-04T05:06:07.123Z')
    assert.ok(Math.abs(isoMs((await alice.node(r.created.b.id)).modified) - Date.now()) < 60_000)
    assert.deepEqual(r.notCreated.c.properties, ['accessed'])
  })

  it('C20 returns the three dates as sent', async () => {
    const { alice } = await world()
    const dates = {
      created: '2026-01-01T00:00:00Z',
      modified: '2026-02-02T00:00:00Z',
      accessed: '2026-03-03T00:00:00.5Z',
    }
    const id = await alice.dir('d', null, dates)
    const n = await alice.node(id)
    assert.deepEqual([n.created, n.modified, n.accessed], [dates.created, dates.modified, '2026-03-03T00:00:00.500Z'])
  })

  it('C21 returns only the asked properties, always with id and @type', async () => {
    const { alice } = await world()
    const id = await alice.dir('d')
    assert.deepEqual(await alice.node(id, ['name']), { '@type': 'Directory', id, name: 'd' })
  })

  it('C22 leaves out properties the type does not have', async () => {
    const { alice } = await world()
    const id = await alice.dir('d')
    const n = await alice.node(id, ['name', 'size', 'blobId', 'mediaType', 'executable'])
    assert.deepEqual(Object.keys(n).toSorted(), ['@type', 'id', 'name'])
  })

  it('C23 refuses an unknown property name in get', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/get', { accountId: alice.acc, ids: [], properties: ['colour'] }),
      'invalidArguments',
    )
  })

  it('C24 refuses ids null and too many ids', async () => {
    const { alice } = await world()
    assert.equal(await alice.fails('FileNode/get', { accountId: alice.acc, ids: null }), 'requestTooLarge')
    const ids = Array.from({ length: 501 }, (_, i) => `x${i}`)
    assert.equal(await alice.fails('FileNode/get', { accountId: alice.acc, ids }), 'requestTooLarge')
  })

  it('C25 answers a repeated id once and an unknown id in notFound', async () => {
    const { alice } = await world()
    const id = await alice.dir('d')
    const got = await alice.get([id, id, 'Fnone'], ['name'])
    assert.equal(got.list.length, 1)
    assert.deepEqual(got.notFound, ['Fnone'])
  })

  it('C26 adds the parents of two siblings once each, after the requested nodes', async () => {
    const { alice } = await world()
    const top = await alice.dir('top')
    const mid = await alice.dir('mid', top)
    const a = await alice.file('a', 'x', mid)
    const b = await alice.file('b', 'x', mid)
    const got = await alice.m('FileNode/get', {
      accountId: alice.acc,
      ids: [a, b],
      properties: ['name'],
      fetchParents: true,
    })
    assert.deepEqual(
      got.list.map((n: Json) => n.id),
      [a, b, mid, top],
    )
  })

  it('C27 refuses a non-boolean fetchParents', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/get', { accountId: alice.acc, ids: [], fetchParents: 'yes' }),
      'invalidArguments',
    )
  })

  it('C28 leaves Directory properties out of a File', async () => {
    const { alice } = await world()
    const id = await alice.file('f')
    const n = await alice.node(id, ['name', 'myRights', 'shareWith', 'isSubscribed', 'role'])
    assert.deepEqual(Object.keys(n).toSorted(), ['@type', 'id', 'name'])
  })

  it('C29 refuses a create past maxFileNodeDepth', async () => {
    const { alice } = await world()
    const cap = (await (await alice.h.fetch('/jmap/session', { token: alice.token })).json()) as Json
    const depth = cap.accounts[alice.acc].accountCapabilities['urn:ietf:params:jmap:filenode'].maxFileNodeDepth
    let parent: string | null = null
    for (let i = 0; i < depth; i++) parent = await alice.dir(`d${i}`, parent)
    const r = await alice.set({ create: { x: { '@type': 'Directory', parentId: parent, name: 'too-deep' } } })
    assert.deepEqual(r.notCreated.x.properties, ['parentId'])
  })

  it('C30 refuses a move that would put a subtree too deep and moves nothing', async () => {
    const { alice } = await world()
    const cap = (await (await alice.h.fetch('/jmap/session', { token: alice.token })).json()) as Json
    const depth = cap.accounts[alice.acc].accountCapabilities['urn:ietf:params:jmap:filenode'].maxFileNodeDepth
    let parent: string | null = null
    for (let i = 0; i < depth - 1; i++) parent = await alice.dir(`d${i}`, parent)
    const sub = await alice.dir('sub')
    await alice.dir('subsub', sub)
    const r = await alice.set({ update: { [sub]: { parentId: parent } } })
    assert.deepEqual(r.notUpdated[sub].properties, ['parentId'])
    assert.equal((await alice.node(sub)).parentId, null)
  })

  it('C31 refuses shareWith on a create by a user who may only add children', async () => {
    const { alice, bob, carol } = await world()
    const drop = await alice.dir('drop')
    await alice.share(drop, bob, { mayRead: true, mayAddChildren: true })
    const r = await bob.set(
      {
        create: {
          x: { '@type': 'Directory', parentId: drop, name: 'x', shareWith: { [carol.pid]: { mayRead: true } } },
        },
      },
      alice.acc,
    )
    assert.equal(r.notCreated.x.type, 'forbidden')
  })
})
