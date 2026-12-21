import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import type { Json } from '../support.ts'
import { READ, world } from './kit.ts'

const dirNode = (name: string, parentId: string | null = null, more: Record<string, unknown> = {}) => ({
  '@type': 'Directory',
  parentId,
  name,
  ...more,
})

describe('FileNode: sharing on create and update', () => {
  it('shares and subscribes a Directory in the call that creates it', async () => {
    const { alice, bob } = await world({ groups: { staff: ['bob'] } })
    const r = await alice.set({ create: { d: dirNode('d', null, { shareWith: { [bob.pid]: READ } }) } })
    const id = r.created.d.id
    assert.deepEqual((await bob.node(id, ['name', 'myRights'], alice.acc)).myRights.mayRead, true)
    assert.deepEqual(Object.keys((await alice.node(id, ['shareWith'])).shareWith), [bob.pid])
  })

  it('shares a child of a Directory created in the same call', async () => {
    const { alice, bob } = await world()
    const r = await alice.set({
      create: { a: dirNode('a'), b: dirNode('b', '#a', { shareWith: { [bob.pid]: READ } }) },
    })
    assert.ok(r.created.a && r.created.b, JSON.stringify(r))
    assert.equal((await bob.node(r.created.b.id, ['name'], alice.acc)).name, 'b')
  })

  it('takes a created Directory back when its sharing is refused', async () => {
    const { alice } = await world()
    const nobody = `P${Buffer.from('nobody').toString('base64url')}`
    const r = await alice.set({ create: { d: dirNode('d', null, { shareWith: { [nobody]: READ } }) } })
    assert.equal(r.notCreated.d.type, 'forbidden')
    assert.deepEqual(await alice.names({ filter: { name: 'd' } }), [])
  })

  it('subscribes a sharee by create into a shared account', async () => {
    const { alice, bob } = await world({ groups: { staff: ['bob'] } })
    const top = await alice.dir('top')
    await alice.shareGroup(top, { mayRead: true, mayAddChildren: true })
    const r = await bob.set({ create: { d: dirNode('d', top, { isSubscribed: true }) } }, alice.acc)
    assert.equal((await bob.node(r.created.d.id, ['isSubscribed'], alice.acc)).isSubscribed, true)
  })

  it('replaces the whole shareWith map of a Directory', async () => {
    const { alice, bob, carol } = await world()
    const d = await alice.dir('d', null, { shareWith: { [bob.pid]: READ } })
    await alice.set({ update: { [d]: { shareWith: { [carol.pid]: READ } } } })
    assert.deepEqual(Object.keys((await alice.node(d, ['shareWith'])).shareWith), [carol.pid])
  })
})

describe('FileNode copy: arguments and references', () => {
  const copy = (who: Json, create: Json, more: Record<string, unknown> = {}) =>
    who.m('FileNode/copy', { fromAccountId: who.acc, accountId: who.acc, create, ...more })

  it('copies into a Directory that another copy of the call made', async () => {
    const { alice } = await world()
    const src = await alice.dir('src')
    const f = await alice.file('f.txt')
    const r = await copy(alice, {
      b: { id: f, parentId: '#a' },
      a: { id: src, parentId: null, name: 'src2' },
    })
    assert.ok(r.created.a && r.created.b, JSON.stringify(r))
    assert.equal((await alice.node(r.created.b.id)).parentId, r.created.a.id)
  })

  it('refuses circular and unknown copy parents', async () => {
    const { alice } = await world()
    const f = await alice.file('f.txt')
    const r = await copy(alice, {
      a: { id: f, parentId: '#b', name: 'a' },
      b: { id: f, parentId: '#a', name: 'b' },
      c: { id: f, parentId: '#none', name: 'c' },
    })
    for (const k of ['a', 'b', 'c']) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
  })

  it('refuses bad overrides and unknown parents', async () => {
    const { alice } = await world()
    const f = await alice.file('f.txt')
    const bad = (override: Record<string, unknown>) =>
      copy(alice, { c: { id: f, parentId: null, name: 'x', ...override } })
    for (const override of [
      { mediaType: 'nonsense' },
      { executable: 'yes' },
      { modified: 'yesterday' },
      { name: '' },
      { parentId: 5 },
      { id: '' },
    ]) {
      const r = await bad(override)
      assert.equal(r.notCreated.c.type, 'invalidProperties', JSON.stringify(override))
    }
    const missing = await copy(alice, { c: { id: f, parentId: 'Fnone' } })
    assert.equal(missing.notCreated.c.type, 'invalidProperties')
    const file = await copy(alice, { c: { id: f, parentId: f } })
    assert.equal(file.notCreated.c.type, 'invalidProperties')
  })

  it('takes media type, executable and dates as overrides', async () => {
    const { alice } = await world()
    const f = await alice.file('f.txt')
    const r = await copy(alice, {
      c: {
        id: f,
        parentId: null,
        name: 'g.txt',
        mediaType: 'text/plain',
        executable: true,
        created: null,
        accessed: '2020-01-01T00:00:00Z',
      },
    })
    const n = await alice.node(r.created.c.id)
    assert.deepEqual([n.mediaType, n.executable, n.accessed], ['text/plain', true, '2020-01-01T00:00:00Z'])
  })

  it('refuses a malformed create map and onSuccessDestroyOriginal', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/copy', { fromAccountId: alice.acc, accountId: alice.acc, create: { c: 'x' } }),
      'invalidArguments',
    )
    assert.equal(
      await alice.fails('FileNode/copy', {
        fromAccountId: alice.acc,
        accountId: alice.acc,
        create: {},
        onSuccessDestroyOriginal: 'yes',
      }),
      'invalidArguments',
    )
  })
})

describe('FileNode direct write: headers', () => {
  const put = (who: Json, id: string, body: string, headers: Record<string, string> = {}) =>
    who.h.fetch(`/jmap/files/write/${id}`, { method: 'PUT', token: who.token, headers, body })

  it('takes an If-Match list that holds the current tag and refuses a weak or malformed one', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'old')
    const tag = (await alice.node(f)).blobId
    assert.equal((await put(alice, f, 'a', { 'if-match': `"zzz", "${tag}"` })).status, 200)
    const now = (await alice.node(f)).blobId
    assert.equal((await put(alice, f, 'b', { 'if-match': `W/"${now}"` })).status, 412)
    assert.equal((await put(alice, f, 'b', { 'if-match': 'garbage' })).status, 400)
  })

  it('refuses digests that disagree, and one that is no dictionary', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const sha = (s: string) => createHash('sha256').update(s).digest('base64')
    assert.equal(
      (await put(alice, f, 'a', { 'repr-digest': `sha-256=:${sha('a')}:`, 'content-digest': `sha-256=:${sha('b')}:` }))
        .status,
      400,
    )
    assert.equal((await put(alice, f, 'a', { 'repr-digest': 'nonsense' })).status, 400)
    assert.equal((await put(alice, f, 'a', { 'content-digest': `sha-256=:${sha('a')}:` })).status, 200)
  })

  it('answers Want-Repr-Digest for sha as well', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const body = (await (await put(alice, f, 'abc', { 'want-repr-digest': 'sha=2, sha-256=1, md5=1' })).json()) as Json
    assert.equal(body['digest:sha'], createHash('sha1').update('abc').digest('base64'))
    assert.equal(body['digest:sha-256'], createHash('sha256').update('abc').digest('base64'))
  })

  it('refuses a write to a File inside a directory the user may read only', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const f = await alice.file('f', 'x', d)
    await alice.share(d, bob, READ)
    assert.equal((await put(bob, f, 'new')).status, 403)
  })
})
