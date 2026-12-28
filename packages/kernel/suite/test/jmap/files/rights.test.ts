import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Json } from '../support.ts'
import { ALL_RIGHTS, READ, WRITE, type Who, world } from './kit.ts'

const NONE = {
  mayRead: false,
  mayAddChildren: false,
  mayRename: false,
  mayDelete: false,
  mayModifyContent: false,
  mayShare: false,
}
const only = (...names: string[]) => ({ ...NONE, ...Object.fromEntries(names.map((n) => [n, true])) })

/** share/sub/leaf-dir under alice's account, plus other and share/secret. */
async function tree(alice: Who) {
  const share = await alice.dir('share')
  const sub = await alice.dir('sub', share)
  const leafDir = await alice.dir('leaf-dir', sub)
  const secret = await alice.dir('secret', share)
  const other = await alice.dir('other')
  return { share, sub, leafDir, secret, other }
}

describe('FileNode rights and sharing (FILENODE.md §14.14)', () => {
  it('R01 gives a sharee the shared Directory with read rights only and no shareWith', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, READ)
    const n = await bob.node(t.share, null, alice.acc)
    assert.deepEqual(n.myRights, only('mayRead'))
    assert.equal(n.shareWith, null)
  })

  it('R02 hides a top-level node that is not shared', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, READ)
    assert.deepEqual((await bob.get([t.other], null, alice.acc)).notFound, [t.other])
  })

  it('R03 shows a path-only ancestor with real names and null content properties', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.leafDir, bob, READ)
    const n = await bob.node(t.share, null, alice.acc)
    assert.deepEqual(
      [n.id, n['@type'], n.name, n.parentId, n.myRights, n.isSubscribed],
      [t.share, 'Directory', 'share', null, NONE, false],
    )
    for (const k of ['created', 'modified', 'accessed', 'changed', 'role']) assert.equal(n[k], null, k)
  })

  it('R04 lists only the children the user can discover', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.leafDir, bob, READ)
    assert.deepEqual((await bob.query({ filter: { parentId: t.share } }, alice.acc)).ids, [t.sub])
  })

  it('R05 shows a File in a shared Directory in full, without Directory properties', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const f = await alice.file('f.txt', 'x', t.share)
    await alice.share(t.share, bob, READ)
    const n = await bob.node(f, null, alice.acc)
    assert.equal(n.size, 1)
    for (const k of ['myRights', 'shareWith', 'isSubscribed']) assert.equal(k in n, false, k)
  })

  it('R06 gives fetchParents only the path to the node', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.leafDir, bob, READ)
    const got = await bob.m('FileNode/get', {
      accountId: alice.acc,
      ids: [t.leafDir],
      properties: ['name'],
      fetchParents: true,
    })
    assert.deepEqual(
      got.list.map((n: Json) => n.id),
      [t.leafDir, t.sub, t.share],
    )
  })

  it('R07 lets a user create in a Directory only with mayAddChildren', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, READ)
    const no = await bob.set({ create: { n: { '@type': 'Directory', parentId: t.share, name: 'x' } } }, alice.acc)
    assert.equal(no.notCreated.n.type, 'forbidden')
    await alice.share(t.share, bob, only('mayRead', 'mayAddChildren'))
    const yes = await bob.set({ create: { n: { '@type': 'Directory', parentId: t.share, name: 'x' } } }, alice.acc)
    assert.ok(yes.created.n)
  })

  it('R08 refuses a top-level create in another account', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, ALL_RIGHTS)
    const r = await bob.set({ create: { n: { '@type': 'Directory', parentId: null, name: 'x' } } }, alice.acc)
    assert.equal(r.notCreated.n.type, 'forbidden')
  })

  it('R09 lets a user rename only with mayRename', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const f = await alice.file('f', 'x', t.share)
    await alice.share(t.share, bob, only('mayRead'))
    assert.equal((await bob.set({ update: { [f]: { name: 'g' } } }, alice.acc)).notUpdated[f].type, 'forbidden')
    await alice.share(t.share, bob, only('mayRead', 'mayRename', 'mayDelete'))
    assert.ok(f in (await bob.set({ update: { [f]: { name: 'g' } } }, alice.acc)).updated)
  })

  it('R10 moves a File only with mayRename, mayRead and mayAddChildren on the target, and not mayDelete alone', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const f = await alice.file('f', 'x', t.share)
    const dest = await alice.dir('dest', t.share)
    const attempt = async (rights: Record<string, boolean>) => {
      await alice.share(t.share, bob, rights)
      await alice.share(dest, bob, rights)
      const r = await bob.set({ update: { [f]: { parentId: dest } } }, alice.acc)
      return f in (r.updated ?? {})
    }
    assert.equal(await attempt(only('mayRead', 'mayAddChildren')), false)
    assert.equal(await attempt(only('mayRename', 'mayDelete', 'mayAddChildren')), false)
    assert.equal(await attempt(only('mayRead', 'mayRename', 'mayDelete')), false)
    assert.equal(await attempt(only('mayRead', 'mayRename', 'mayDelete', 'mayAddChildren')), true)
  })

  it('R11 refuses a move into a parent when the user has no mayRead on the moved subtree', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const dest = await alice.dir('dest')
    await alice.share(dest, bob, only('mayRead', 'mayAddChildren'))
    await alice.share(t.share, bob, only('mayAddChildren', 'mayRename', 'mayDelete'))
    const r = await bob.set({ update: { [t.sub]: { parentId: dest } } }, alice.acc)
    assert.equal(r.notUpdated?.[t.sub]?.type, 'forbidden')
  })

  it('R12 lets a user destroy only with mayDelete', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const f = await alice.file('f', 'x', t.share)
    await alice.share(t.share, bob, READ)
    assert.equal((await bob.set({ destroy: [f] }, alice.acc)).notDestroyed[f].type, 'forbidden')
    await alice.share(t.share, bob, only('mayRead', 'mayRename', 'mayDelete'))
    assert.deepEqual((await bob.set({ destroy: [f] }, alice.acc)).destroyed, [f])
  })

  it('R13 lets a user replace content only with mayModifyContent on the parent', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const f = await alice.file('f', 'x', t.share)
    await alice.share(t.share, bob, READ)
    const blobId = await bob.upload('new', 'text/plain', alice.acc).catch(() => null)
    await alice.share(t.share, bob, only('mayRead', 'mayAddChildren'))
    const up = await bob.upload('new', 'text/plain', alice.acc)
    assert.equal((await bob.set({ update: { [f]: { blobId: up } } }, alice.acc)).notUpdated[f].type, 'forbidden')
    await alice.share(t.share, bob, only('mayRead', 'mayAddChildren', 'mayModifyContent'))
    assert.ok(f in (await bob.set({ update: { [f]: { blobId: up } } }, alice.acc)).updated)
    assert.equal(blobId, null)
  })

  it('R14 refuses date, executable and mediaType changes without mayModifyContent', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const f = await alice.file('f', 'x', t.share)
    await alice.share(t.share, bob, READ)
    for (const patch of [
      { modified: '2020-01-01T00:00:00Z' },
      { created: '2020-01-01T00:00:00Z' },
      { accessed: '2020-01-01T00:00:00Z' },
      { executable: true },
      { mediaType: 'text/plain' },
    ])
      assert.equal(
        (await bob.set({ update: { [f]: patch } }, alice.acc)).notUpdated[f].type,
        'forbidden',
        JSON.stringify(patch),
      )
  })

  it('R15 lets a user set its own isSubscribed with no write rights', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, READ)
    const r = await bob.set({ update: { [t.share]: { isSubscribed: true } } }, alice.acc)
    assert.ok(t.share in r.updated)
  })

  it('R16a answers {} for a Directory nobody shares with and null where shareWith may not be read', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    assert.deepEqual((await alice.node(t.share, ['shareWith'])).shareWith, {})
    await alice.share(t.share, bob, READ)
    assert.equal((await bob.node(t.share, null, alice.acc)).shareWith, null)
    await alice.share(t.share, bob, only('mayRead', 'mayShare'))
    await alice.set({ update: { [t.share]: { [`shareWith/${bob.pid}`]: null } } })
    assert.deepEqual((await alice.node(t.share, ['shareWith'])).shareWith, {})
  })

  it('R16 shows shareWith only with mayShare, without the owner', async () => {
    const { alice, bob, carol } = await world()
    const t = await tree(alice)
    await alice.share(t.share, carol, READ)
    await alice.share(t.share, bob, READ)
    assert.equal((await bob.node(t.share, null, alice.acc)).shareWith, null)
    await alice.share(t.share, bob, only('mayRead', 'mayShare'))
    const shared = (await bob.node(t.share, null, alice.acc)).shareWith
    assert.deepEqual(Object.keys(shared).toSorted(), [bob.pid, carol.pid].toSorted())
    assert.deepEqual(shared[carol.pid], only('mayRead'))
  })

  it('R17 lets mayShare grant, and refuses a user without it', async () => {
    const { alice, bob, carol } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, only('mayRead', 'mayShare'))
    const ok = await bob.set({ update: { [t.share]: { [`shareWith/${carol.pid}`]: { mayRead: true } } } }, alice.acc)
    assert.ok(t.share in ok.updated)
    await alice.share(t.share, bob, only('mayRead'))
    const no = await bob.set({ update: { [t.share]: { [`shareWith/${carol.pid}`]: { mayRead: false } } } }, alice.acc)
    assert.equal(no.notUpdated[t.share].type, 'forbidden')
  })

  it('R18 lets a user with mayShare remove its own entry and lose access', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, only('mayRead', 'mayShare'))
    const r = await bob.set({ update: { [t.share]: { [`shareWith/${bob.pid}`]: null } } }, alice.acc)
    assert.ok(t.share in r.updated)
    assert.equal(await bob.fails('FileNode/get', { accountId: alice.acc, ids: [t.share] }), 'accountNotFound')
  })

  it('R19 refuses a grant above the granter rights, and lets the owner grant anything', async () => {
    const { alice, bob, carol } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, only('mayRead', 'mayShare'))
    const r = await bob.set(
      { update: { [t.share]: { [`shareWith/${carol.pid}`]: only('mayRead', 'mayRename', 'mayDelete') } } },
      alice.acc,
    )
    assert.equal(r.notUpdated[t.share].type, 'forbidden')
    assert.ok(t.share in (await alice.share(t.share, carol, ALL_RIGHTS)).updated)
  })

  it('R20 refuses the owner, an unknown principal and a malformed principal id as shareWith keys', async () => {
    const { alice } = await world()
    const t = await tree(alice)
    const type = async (key: string) =>
      (await alice.set({ update: { [t.share]: { [`shareWith/${key}`]: READ } } })).notUpdated[t.share].type
    for (const key of [alice.pid, 'Pnot-base64!', '__proto__']) assert.equal(await type(key), 'invalidProperties', key)
    // sharing.md: a principal that is unknown, in another tenant or not a target all get one answer
    assert.equal(await type(`P${Buffer.from('nobody').toString('base64url')}`), 'forbidden')
  })

  it('R21 refuses a rights object with an unknown key or a non-boolean', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    for (const rights of [{ mayFly: true }, { mayRead: 'yes' }])
      assert.equal(
        (await alice.set({ update: { [t.share]: { [`shareWith/${bob.pid}`]: rights } } })).notUpdated[t.share].type,
        'invalidProperties',
      )
  })

  it('R22 grants to a group and follows membership changes', async () => {
    const { alice, bob, carol, h } = await world({ groups: { staff: ['bob', 'carol'] } })
    const t = await tree(alice)
    const group = h.groupId('staff')
    await alice.set({ update: { [t.share]: { [`shareWith/${group}`]: READ } } })
    assert.equal((await carol.node(t.share, ['name'], alice.acc)).name, 'share')
    h.removeFromGroup('staff', 'bob')
    h.advance(120_000)
    assert.equal((await carol.node(t.share, ['name'], alice.acc)).name, 'share')
    assert.deepEqual((await bob.get([t.share], ['name'], alice.acc).catch(() => ({ notFound: [t.share] }))).notFound, [
      t.share,
    ])
  })

  it('R23 follows users_may_share_with_anyone for the anyone principal', async () => {
    const off = await world()
    const t = await tree(off.alice)
    assert.equal(
      (await off.alice.set({ update: { [t.share]: { 'shareWith/anyone': READ } } })).notUpdated[t.share].type,
      'forbidden',
    )
    const on = await world({ shareWithAnyone: true })
    const u = await tree(on.alice)
    assert.ok(u.share in (await on.alice.set({ update: { [u.share]: { 'shareWith/anyone': READ } } })).updated)
  })

  it('R24 never lets a deeper grant take away what an ancestor gives', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, only('mayRead', 'mayRename', 'mayDelete'))
    await alice.share(t.sub, bob, only('mayRead'))
    assert.deepEqual(
      (await bob.node(t.sub, ['myRights'], alice.acc)).myRights,
      only('mayRead', 'mayRename', 'mayDelete'),
    )
  })

  it('R25 lets a deeper grant add rights the ancestor lacks', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, READ)
    await alice.share(t.sub, bob, only('mayRead', 'mayAddChildren'))
    assert.equal((await bob.node(t.sub, ['myRights'], alice.acc)).myRights.mayAddChildren, true)
    assert.equal((await bob.node(t.share, ['myRights'], alice.acc)).myRights.mayAddChildren, false)
  })

  it('R26 hides a revoked share from get and query, and a sharee must resync', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, READ)
    await alice.share(t.other, bob, READ)
    const since = await bob.state(alice.acc)
    await alice.set({ update: { [t.share]: { [`shareWith/${bob.pid}`]: null } } })
    assert.deepEqual((await bob.get([t.share], null, alice.acc)).notFound, [t.share])
    assert.deepEqual((await bob.query({}, alice.acc)).ids, [t.other])
    // an ACL change in the window: the nodes whose rights changed are the whole subtree (CORE.md §1.6)
    assert.equal(
      await bob.fails('FileNode/changes', { accountId: alice.acc, sinceState: since }),
      'cannotCalculateChanges',
    )
  })

  it('R27 lets a drop box user create, and names a clashing sibling that it can see only by name', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, only('mayAddChildren'))
    const blobId = await bob.upload('x', 'text/plain', alice.acc)
    const made = await bob.set(
      { create: { n: { '@type': 'File', parentId: t.share, name: 'new.txt', blobId } } },
      alice.acc,
    )
    assert.ok(made.created.n)
    // CORE.md §5.1: any of l r i x a on an ancestor reveals that a node exists, so the sibling is visible by name
    const clash = await bob.set(
      { create: { n: { '@type': 'Directory', parentId: t.share, name: 'secret' } } },
      alice.acc,
    )
    assert.deepEqual([clash.notCreated.n.type, clash.notCreated.n.existingId], ['alreadyExists', t.secret])
    const renamed = await bob.set(
      { create: { n: { '@type': 'Directory', parentId: t.share, name: 'secret' } }, onExists: 'rename' },
      alice.acc,
    )
    assert.equal(renamed.created.n.name, 'secret (2)')
  })

  it('R28 shows the children of a drop box by name only, with no content properties', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const f = await alice.file('f.txt', 'x', t.share)
    await alice.share(t.share, bob, only('mayAddChildren'))
    const n = await bob.node(f, null, alice.acc)
    assert.equal(n.name, 'f.txt')
    for (const k of ['size', 'blobId', 'created', 'modified']) assert.equal(n[k] ?? null, null, k)
    assert.equal((await bob.node(t.share, ['name'], alice.acc)).name, 'share')
  })

  it('R29 refuses to destroy a Directory with children unless onDestroyRemoveChildren', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, only('mayDelete', 'mayRename', 'mayRead'))
    const plain = await bob.set({ destroy: [t.share] }, alice.acc)
    assert.equal(plain.notDestroyed[t.share].type, 'nodeHasChildren')
    const all = await bob.set({ destroy: [t.share], onDestroyRemoveChildren: true }, alice.acc)
    assert.deepEqual(all.destroyed.includes(t.share), true)
  })

  it('R30 lets a reader download a File blob and refuses a user with no grant', async () => {
    const { alice, bob, carol } = await world()
    const t = await tree(alice)
    const f = await alice.file('f.txt', 'secret bytes', t.share)
    await alice.share(t.share, bob, READ)
    const blobId = (await alice.node(f)).blobId
    const ok = await bob.download(blobId, 'f.txt', alice.acc)
    assert.equal(ok.status, 200)
    assert.equal(await bob.body(ok), 'secret bytes')
    assert.equal((await carol.download(blobId, 'f.txt', alice.acc)).status, 404)
  })

  it('R31 gives no access to a user of another tenant', async () => {
    const { alice, h } = await world({ foreign: true })
    const t = await tree(alice)
    const r = await alice.set({ update: { [t.share]: { [`shareWith/${h.foreignId}`]: READ } } })
    assert.ok(['invalidProperties', 'forbidden'].includes(r.notUpdated?.[t.share]?.type ?? 'none'))
  })

  it('R32 charges a sharee write to the owner', async () => {
    const { alice, bob } = await world({ quota: 10_000 })
    const t = await tree(alice)
    await alice.share(t.share, bob, WRITE)
    const used = async () => (await alice.m('Quota/get', { accountId: alice.acc, ids: ['storage'] })).list[0].used
    const before = await used()
    const blobId = await bob.upload('x'.repeat(50), 'text/plain', alice.acc)
    await bob.set({ create: { n: { '@type': 'File', parentId: t.share, name: 'f', blobId } } }, alice.acc)
    assert.equal((await used()) - before, 50)
  })

  it('R33 refuses a sharee upload when the owner is at the quota', async () => {
    const { alice, bob } = await world({ quota: 100 })
    const t = await tree(alice)
    await alice.file('big', 'x'.repeat(100), t.share)
    await alice.share(t.share, bob, WRITE)
    const blobId = await bob.upload('y', 'text/plain', alice.acc)
    const r = await bob.set({ create: { n: { '@type': 'File', parentId: t.share, name: 'f', blobId } } }, alice.acc)
    assert.equal(r.notCreated.n.type, 'overQuota')
  })

  it('R34 subscribes a direct grantee, not a group member, and always the owner', async () => {
    const { alice, bob, carol } = await world({ groups: { staff: ['carol'] } })
    const t = await tree(alice)
    await alice.share(t.share, bob, READ)
    await alice.shareGroup(t.sub, READ)
    assert.equal((await bob.node(t.share, ['isSubscribed'], alice.acc)).isSubscribed, true)
    assert.equal((await carol.node(t.sub, ['isSubscribed'], alice.acc)).isSubscribed, false)
    assert.equal((await alice.node(t.share, ['isSubscribed'])).isSubscribed, true)
  })

  it('R35 puts the account in the session when a sharee subscribes, without touching the owner', async () => {
    const { alice, bob } = await world({ groups: { staff: ['bob'] } })
    const t = await tree(alice)
    await alice.shareGroup(t.share, READ)
    const aliceBefore = await alice.state()
    const changed = (await alice.node(t.share)).changed
    await bob.set({ update: { [t.share]: { isSubscribed: true } } }, alice.acc)
    const s = (await (await bob.h.fetch('/jmap/session', { token: bob.token })).json()) as Json
    assert.ok(s.accounts[alice.acc])
    assert.equal((await alice.node(t.share)).changed, changed)
    assert.ok(aliceBefore)
  })

  it('R36 reports a File moved into a shared Directory to the sharee', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const f = await alice.file('f', 'x', t.other)
    await alice.share(t.share, bob, READ)
    const since = await bob.state(alice.acc)
    await alice.set({ update: { [f]: { parentId: t.share } } })
    assert.ok((await bob.m('FileNode/changes', { accountId: alice.acc, sinceState: since })).updated.includes(f))
  })

  it('R37 reports the nodes of a subtree moved out of a share as destroyed', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, READ)
    const since = await bob.state(alice.acc)
    await alice.set({ update: { [t.sub]: { parentId: t.other } } })
    const r = await bob.m('FileNode/changes', { accountId: alice.acc, sinceState: since })
    assert.ok(r.destroyed.includes(t.sub))
  })

  it('R38 makes a sharee of a newly shared subtree resync, and query and get show every node', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const sub = await alice.dir('sub', d)
    const ids = [sub]
    for (let i = 0; i < 40; i++) ids.push(await alice.file(`f${i}`, 'x', sub))
    await alice.share(d, bob, READ)
    assert.equal(
      await bob.fails('FileNode/changes', { accountId: alice.acc, sinceState: 'f0' }),
      'cannotCalculateChanges',
    )
    const q = await bob.query({ calculateTotal: true, limit: 500 }, alice.acc)
    assert.deepEqual(q.ids.toSorted(), [d, ...ids].toSorted())
    assert.equal((await bob.get(ids, ['name'], alice.acc)).list.length, ids.length)
  })

  it('R39 gives a sharee of a subtree over the change window a page of changes, and query and get work', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    await alice.fill(d, 2000)
    await alice.share(d, bob, READ)
    const r = await bob.m('FileNode/changes', { accountId: alice.acc, sinceState: 'f0', maxChanges: 500 })
    assert.ok(r.created.length >= 1 && r.created.length <= 500)
    assert.equal((await bob.query({ filter: { parentId: d }, calculateTotal: true, limit: 1 }, alice.acc)).total, 2000)
  })

  it('R40 notifies a sharee of a grant and a revoke', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    await alice.share(t.share, bob, READ)
    await alice.set({ update: { [t.share]: { [`shareWith/${bob.pid}`]: null } } })
    const q = await bob.m('ShareNotification/query', { accountId: bob.acc })
    const got = await bob.m('ShareNotification/get', { accountId: bob.acc, ids: q.ids })
    const mine = got.list.filter((n: Json) => n.objectType === 'FileNode' && n.objectId === t.share)
    assert.equal(mine.length, 2)
    assert.deepEqual(mine.map((n: Json) => [n.oldRights === null, n.newRights === null]).toSorted(), [
      [false, true],
      [true, false],
    ])
  })

  it('R41 refuses a move into another account and points to copy', async () => {
    const { alice, bob } = await world()
    const t = await tree(alice)
    const f = await alice.file('f', 'x', t.share)
    await alice.share(t.share, bob, WRITE)
    const mine = await bob.dir('mine')
    const r = await bob.set({ update: { [f]: { parentId: mine } } }, alice.acc)
    assert.equal(r.notUpdated[f].type, 'invalidProperties')
  })
})
