import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { BlobId } from 'haraka/core'
import { type FileNodeId, type FileQuery, foldName, ROOT_ID } from 'haraka-suite/files'
import type { AsyncFilesTables, FileChangeRow, FileLockRow, FileNodeRow } from 'haraka-suite/store'

/**
 * One account's tables for a test: a fresh account with no rows, and `rejects` for a call that must fail (it must
 * leave the unit usable: Postgres rolls a failed statement back to a savepoint).
 */
export interface FilesTablesInstance {
  readonly tables: AsyncFilesTables
  rejects(fn: () => Promise<unknown>): Promise<void>
  close(): Promise<void>
}

/** A driver's `FilesTables`, held to the same row semantics by every implementation. */
export interface FilesTablesHarness {
  readonly name: string
  open(): Promise<FilesTablesInstance>
}

const id = (s: string) => s as FileNodeId
const blob = (s: string) => s as BlobId
const ROOT = id(ROOT_ID)

export function dir(name: string, parent: string | null, over: Partial<FileNodeRow> = {}): FileNodeRow {
  return {
    id: id(`D-${name}`),
    parent: parent === null ? null : id(parent),
    name,
    nameKey: foldName(name),
    type: 'directory',
    role: null,
    blob: null,
    size: 0,
    mediaType: null,
    executable: false,
    created: 1000,
    modified: 1000,
    accessed: 1000,
    changed: 1000,
    modseq: 1n,
    createdToken: 1n,
    syncToken: 1n,
    trashed: null,
    state: 0,
    ...over,
  }
}

export function file(name: string, parent: string, over: Partial<FileNodeRow> = {}): FileNodeRow {
  return dir(name, parent, {
    id: id(`F-${name}`),
    type: 'file',
    blob: blob('b1'),
    size: 5,
    mediaType: 'text/plain',
    ...over,
  })
}

const change = (over: Partial<FileChangeRow> = {}): FileChangeRow => ({
  token: 1n,
  node: id('F-a'),
  parent: ROOT,
  name: 'a',
  op: 'put',
  isDir: false,
  createdToken: 1n,
  ...over,
})

const lock = (over: Partial<FileLockRow> = {}): FileLockRow => ({
  token: 'urn:uuid:1',
  node: id('F-a'),
  principal: 'p1' as FileLockRow['principal'],
  owner: '<owner/>',
  infinite: false,
  expiresAt: 5000,
  created: 1000,
  ...over,
})

const query = (over: Partial<FileQuery> = {}): FileQuery => ({ filter: null, sort: [], depth: null, ...over })
const ids = (rows: readonly FileNodeRow[]) => rows.map((r) => r.id)

export function filesTablesTests(h: FilesTablesHarness): void {
  const live: FilesTablesInstance[] = []
  afterEach(async () => {
    for (const x of live.splice(0)) await x.close()
  })

  /** An account holding only the root row. */
  const open = async () => {
    const x = await h.open()
    live.push(x)
    await x.tables.putNode(dir('', null, { id: ROOT, role: 'root', nameKey: '' }))
    return { t: x.tables, rejects: x.rejects }
  }

  /** root > Docs > (a.txt, B > c.txt); root > Trash; root > z.bin. */
  const tree = async () => {
    const x = await open()
    const { t } = x
    await t.putNode(dir('Docs', ROOT_ID))
    await t.putNode(dir('Trash', ROOT_ID, { id: id('trash'), role: 'trash' }))
    await t.putNode(file('a.txt', 'D-Docs'))
    await t.putNode(dir('B', 'D-Docs'))
    await t.putNode(file('c.txt', 'D-B', { blob: blob('b2'), size: 7 }))
    await t.putNode(
      file('z.bin', ROOT_ID, { mediaType: 'application/octet-stream', size: 50, created: 3000, modified: 3000 }),
    )
    return x
  }

  describe(`${h.name}: files tables: account row`, () => {
    it('starts unseeded at token 0 and stores what the engine sets', async () => {
      const { t } = await open()
      assert.deepEqual(await t.account(), { token: 0n, trimmedBelow: 1n, seeded: false, storage: 0, nodes: 0 })
      await t.setAccount({ token: 2n ** 62n, trimmedBelow: 5n, seeded: true, storage: 123, nodes: 4 })
      assert.deepEqual(await t.account(), { token: 2n ** 62n, trimmedBelow: 5n, seeded: true, storage: 123, nodes: 4 })
      await t.setAccount({ token: 1n, trimmedBelow: 1n, seeded: false, storage: 0, nodes: 0 })
      assert.equal((await t.account()).seeded, false)
    })
  })

  describe(`${h.name}: files tables: nodes`, () => {
    it('round-trips every field of a file, a directory and a trashed top node', async () => {
      const { t } = await open()
      const trash = dir('Trash', ROOT_ID, { id: id('trash'), role: 'trash' })
      const f = file('a.txt', ROOT_ID, {
        executable: true,
        modseq: 2n ** 40n,
        createdToken: 3n,
        syncToken: 4n,
        trashed: { at: 99, parent: id('D-gone'), name: 'old.txt' },
      })
      await t.putNode(trash)
      await t.putNode(f)
      assert.deepEqual(await t.node(f.id), f)
      assert.deepEqual(await t.node(trash.id), trash)
      assert.equal(await t.node(id('nope')), undefined)
    })

    it('replaces by id and keeps the ACL and subscription rows of the node', async () => {
      const { t } = await open()
      const d = dir('A', ROOT_ID)
      await t.putNode(d)
      await t.putAcl(d.id, 'u1', 'lr')
      await t.putSubscription({ principal: 'u1', node: d.id, subscribed: true })
      await t.putNode({ ...d, name: 'B', nameKey: 'b', modseq: 2n })
      assert.equal((await t.node(d.id))?.name, 'B')
      assert.deepEqual(await t.acl(d.id), [{ node: d.id, grantee: 'u1', rights: 'lr' }])
      assert.equal((await t.subscriptions('u1')).length, 1)
    })

    it('finds a live child by name key; a hidden row holds no name; a live duplicate is refused', async () => {
      const { t, rejects } = await open()
      await t.putNode(dir('Docs', ROOT_ID))
      await t.putNode(file('docs', ROOT_ID, { id: id('F-hidden'), state: 1 }))
      assert.equal((await t.child(ROOT, 'docs'))?.id, id('D-Docs'))
      assert.equal(await t.child(ROOT, 'Docs'), undefined)
      await rejects(() => t.putNode(file('DOCS', ROOT_ID, { id: id('F-dup') })))
    })

    it('refuses a second live node with a role, a file without a blob and a missing parent', async () => {
      const { t, rejects } = await open()
      await t.putNode(dir('Trash', ROOT_ID, { id: id('trash'), role: 'trash' }))
      await rejects(() => t.putNode(dir('Trash2', ROOT_ID, { role: 'trash' })))
      await rejects(() => t.putNode({ ...file('a', ROOT_ID), blob: null }))
      await rejects(() => t.putNode(file('a', 'missing')))
    })

    it('pages live children in (name key, id) order from the last cursor and counts them', async () => {
      const { t } = await open()
      for (const n of ['b', 'a', 'c', 'D']) await t.putNode(file(n, ROOT_ID))
      await t.putNode(file('e', ROOT_ID, { state: 2 }))
      assert.deepEqual(
        (await t.children(ROOT, '', 3)).map((n) => n.name),
        ['a', 'b', 'c'],
      )
      assert.deepEqual(
        (await t.children(ROOT, 'c\u0000F-c', 3)).map((n) => n.name),
        ['D'],
      )
      assert.deepEqual(
        (await t.children(ROOT, 'c\u0000F-d', 3)).map((n) => n.name),
        ['D'],
      )
      assert.deepEqual(await t.children(ROOT, 'd\u0000F-D', 3), [])
      assert.equal(await t.childCount(ROOT), 4)
      assert.equal(await t.childCount(id('F-a')), 0)
    })
  })

  describe(`${h.name}: files tables: tree reads`, () => {
    it('finds the live directory of a role', async () => {
      const { t } = await tree()
      assert.equal((await t.byRole('trash'))?.id, id('trash'))
      assert.equal((await t.byRole('root'))?.id, ROOT)
      await t.putNode(dir('Trash', ROOT_ID, { id: id('trash'), role: 'trash', state: 1 }))
      assert.equal(await t.byRole('trash'), undefined)
    })

    it('lists ancestors root first, whatever the states, and nothing for an unknown id', async () => {
      const { t } = await tree()
      await t.putNode(dir('B', 'D-Docs', { state: 1 }))
      assert.deepEqual(ids(await t.ancestors(id('F-c.txt'))), [ROOT, id('D-Docs'), id('D-B'), id('F-c.txt')])
      assert.deepEqual(ids(await t.ancestors(ROOT)), [ROOT])
      assert.deepEqual(await t.ancestors(id('nope')), [])
    })

    it('lists a subtree parents first, in every state, up to the limit', async () => {
      const { t } = await tree()
      await t.putNode(file('h.txt', 'D-Docs', { state: 2 }))
      assert.deepEqual(ids(await t.subtree(id('D-Docs'), 100)), [
        id('D-Docs'),
        id('D-B'),
        id('F-a.txt'),
        id('F-h.txt'),
        id('F-c.txt'),
      ])
      assert.deepEqual(ids(await t.subtree(id('D-Docs'), 2)), [id('D-Docs'), id('D-B')])
      assert.deepEqual(ids(await t.subtree(id('F-z.bin'), 10)), [id('F-z.bin')])
      assert.deepEqual(await t.subtree(id('nope'), 10), [])
    })

    it('finds live files by blob, scans every row by id and lists rows by state', async () => {
      const { t } = await tree()
      await t.putNode(file('gone', ROOT_ID, { state: 1 }))
      await t.putNode(file('held', ROOT_ID, { state: 2 }))
      assert.deepEqual(ids(await t.byBlob(blob('b1'), 10)).sort(), [id('F-a.txt'), id('F-z.bin')])
      assert.equal((await t.byBlob(blob('b1'), 1)).length, 1)
      assert.deepEqual(ids(await t.byState(1, 10)), [id('F-gone')])
      assert.deepEqual(ids(await t.byState(2, 10)), [id('F-held')])
      assert.equal((await t.byState(2, 0)).length, 0)
      const all = await t.scan('', 100)
      assert.deepEqual(ids(all), ids(all).toSorted())
      assert.equal(all.length, 9)
      assert.deepEqual(ids(await t.scan(all[6]?.id as FileNodeId, 100)), ids(all.slice(7)))
      assert.equal((await t.scan('', 3)).length, 3)
    })

    it('lists the distinct blobs of rows in every state after a cursor', async () => {
      const { t } = await tree()
      await t.putNode(file('gone', ROOT_ID, { state: 1, blob: blob('b0') }))
      await t.putNode(file('held', ROOT_ID, { state: 2, blob: blob('b3') }))
      assert.deepEqual(await t.blobs('', 10), ['b0', 'b1', 'b2', 'b3'])
      assert.deepEqual(await t.blobs(blob('b1'), 10), ['b2', 'b3'])
      assert.deepEqual(await t.blobs('', 2), ['b0', 'b1'])
    })

    it('lists live top nodes of trashed subtrees older than a time, oldest first', async () => {
      const { t } = await tree()
      const trashed = (name: string, at: number, over: Partial<FileNodeRow> = {}) =>
        file(name, 'trash', { trashed: { at, parent: ROOT, name }, ...over })
      await t.putNode(trashed('new', 300))
      await t.putNode(trashed('old', 100))
      await t.putNode(trashed('mid', 200))
      await t.putNode(trashed('hidden', 50, { state: 1 }))
      assert.deepEqual(ids(await t.trashedBefore(250, 10)), [id('F-old'), id('F-mid')])
      assert.deepEqual(ids(await t.trashedBefore(1000, 1)), [id('F-old')])
      assert.deepEqual(await t.trashedBefore(100, 10), [])
    })

    it('removes a node with its ACL, subscription and lock rows, and refuses to orphan children', async () => {
      const { t, rejects } = await tree()
      await t.putAcl(id('D-B'), 'u1', 'lr')
      await t.putSubscription({ principal: 'u1', node: id('D-B'), subscribed: true })
      await t.putLock(lock({ node: id('D-B') }))
      await rejects(() => t.removeNode(id('D-B')))
      await t.removeNode(id('F-c.txt'))
      await t.removeNode(id('D-B'))
      assert.equal(await t.node(id('D-B')), undefined)
      assert.deepEqual(await t.acl(id('D-B')), [])
      assert.deepEqual(await t.subscriptions('u1'), [])
      assert.equal(await t.lock('urn:uuid:1'), undefined)
    })
  })

  describe(`${h.name}: files tables: search`, () => {
    const found = async (t: AsyncFilesTables, q: FileQuery, after: FileNodeId | '' = '', limit = 100) =>
      ids((await t.search(q, after, limit)).rows).filter((i) => i !== ROOT)

    it('returns live rows by ascending id and pages with a cursor', async () => {
      const { t } = await tree()
      await t.putNode(file('gone', ROOT_ID, { state: 1 }))
      await t.putNode(file('held', ROOT_ID, { state: 2 }))
      const all = await found(t, query())
      assert.deepEqual(all, [...all].sort())
      assert.ok(!all.includes(id('F-gone')) && !all.includes(id('F-held')))
      const first = await t.search(query(), '', 2)
      assert.equal(first.rows.length, 2)
      assert.equal(first.last, first.rows[1]?.id)
      const rest = await t.search(query(), first.last as FileNodeId, 100)
      assert.equal(rest.last, null)
      assert.deepEqual([...ids(first.rows), ...ids(rest.rows)], ids((await t.search(query(), '', 100)).rows))
      assert.equal((await t.search(query(), '', 100)).last, null)
    })

    it('narrows by the plain conditions of a filter, alone or inside AND', async () => {
      const { t } = await tree()
      const only = (filter: FileQuery['filter']) => found(t, query({ filter }))
      assert.deepEqual(await only({ parentId: id('D-Docs') }), [id('D-B'), id('F-a.txt')])
      assert.deepEqual(await only({ isTopLevel: true, nodeType: 'file' }), [id('F-z.bin')])
      assert.deepEqual(await only({ isTopLevel: false, nodeType: 'file' }), [id('F-a.txt'), id('F-c.txt')])
      assert.deepEqual(await only({ nodeType: 'directory', parentId: id('D-Docs') }), [id('D-B')])
      assert.deepEqual(await only({ role: 'trash' }), [id('trash')])
      assert.deepEqual(await only({ hasAnyRole: true }), [id('trash')])
      assert.equal((await only({ hasAnyRole: false })).includes(id('trash')), false)
      assert.deepEqual(await only({ blobId: blob('b2') }), [id('F-c.txt')])
      assert.deepEqual(await only({ isExecutable: true }), [])
      assert.equal((await only({ isExecutable: false })).length, 6)
      assert.deepEqual(await only({ createdAfter: 3000 }), [id('F-z.bin')])
      assert.equal((await only({ createdAfter: 3001 })).length, 0)
      assert.equal((await only({ createdBefore: 3000 })).length, 5)
      assert.deepEqual(await only({ modifiedAfter: 3000 }), [id('F-z.bin')])
      assert.equal((await only({ modifiedBefore: 1000 })).length, 0)
      assert.deepEqual(await only({ accessedAfter: 1001 }), [])
      assert.equal((await only({ accessedBefore: 1001 })).length, 6)
      assert.deepEqual(await only({ nodeType: 'file', minSize: 7, maxSize: 50 }), [id('F-c.txt')])
      assert.deepEqual(
        await only({
          operator: 'AND',
          conditions: [{ nodeType: 'file' }, { operator: 'AND', conditions: [{ minSize: 50 }] }],
        }),
        [id('F-z.bin')],
      )
    })

    it('leaves OR, NOT and the text conditions to the engine: a superset comes back', async () => {
      const { t } = await tree()
      const everything = await found(t, query())
      assert.deepEqual(
        await found(t, query({ filter: { operator: 'OR', conditions: [{ role: 'trash' }, { minSize: 50 }] } })),
        everything,
      )
      assert.deepEqual(
        await found(t, query({ filter: { operator: 'NOT', conditions: [{ role: 'trash' }] } })),
        everything,
      )
      assert.deepEqual(
        await found(t, query({ filter: { name: 'a.txt', nameMatch: '*', text: 'a', mediaType: 'x' } })),
        everything,
      )
    })

    it('keeps to the subtrees of a scope, the nodes they start at included', async () => {
      const { t } = await tree()
      assert.deepEqual(await found(t, query({ scope: [id('D-B')] })), [id('D-B'), id('F-c.txt')])
      assert.deepEqual(await found(t, query({ scope: [id('F-z.bin'), id('D-B')] })), [
        id('D-B'),
        id('F-c.txt'),
        id('F-z.bin'),
      ])
      assert.deepEqual(await found(t, query({ scope: [] })), [])
      assert.deepEqual(await found(t, query({ scope: [id('D-Docs')], filter: { nodeType: 'file' } })), [
        id('F-a.txt'),
        id('F-c.txt'),
      ])
    })
  })

  describe(`${h.name}: files tables: ACL, subscriptions, locks`, () => {
    it('sets, replaces and removes ACL entries; aclFor finds the entries of any grantee', async () => {
      const { t } = await tree()
      await t.putAcl(id('D-Docs'), 'u1', 'lr')
      await t.putAcl(id('D-Docs'), 'u2', 'lrwix')
      await t.putAcl(id('D-B'), 'u1', 'lrwixa')
      await t.putAcl(id('D-Docs'), 'u1', 'lrw')
      assert.deepEqual(await t.acl(id('D-Docs')), [
        { node: id('D-Docs'), grantee: 'u1', rights: 'lrw' },
        { node: id('D-Docs'), grantee: 'u2', rights: 'lrwix' },
      ])
      assert.deepEqual((await t.aclFor(['u1', 'anyone'])).map((a) => `${a.node}:${a.grantee}:${a.rights}`).sort(), [
        'D-B:u1:lrwixa',
        'D-Docs:u1:lrw',
      ])
      assert.deepEqual(await t.aclFor([]), [])
      await t.putAcl(id('D-Docs'), 'u1', null)
      await t.putAcl(id('D-Docs'), 'nobody', null)
      assert.deepEqual(
        (await t.acl(id('D-Docs'))).map((a) => a.grantee),
        ['u2'],
      )
    })

    it('keeps a subscription per principal and node, and an unsubscribed row', async () => {
      const { t } = await tree()
      await t.putSubscription({ principal: 'u1', node: id('D-Docs'), subscribed: true })
      await t.putSubscription({ principal: 'u1', node: id('D-B'), subscribed: false })
      await t.putSubscription({ principal: 'u2', node: id('D-B'), subscribed: true })
      await t.putSubscription({ principal: 'u1', node: id('D-Docs'), subscribed: false })
      assert.deepEqual(await t.subscriptions('u1'), [
        { principal: 'u1', node: id('D-B'), subscribed: false },
        { principal: 'u1', node: id('D-Docs'), subscribed: false },
      ])
      assert.equal((await t.subscriptions('u3')).length, 0)
    })

    it('stores locks and finds those rooted at nodes, expired or not', async () => {
      const { t } = await tree()
      const a = lock({ token: 'urn:uuid:a', node: id('F-a.txt'), owner: null })
      const b = lock({ token: 'urn:uuid:b', node: id('D-B'), infinite: true, expiresAt: 10 })
      await t.putLock(a)
      await t.putLock(b)
      assert.deepEqual(await t.lock('urn:uuid:a'), a)
      assert.deepEqual(await t.lock('urn:uuid:b'), b)
      assert.equal(await t.lock('urn:uuid:c'), undefined)
      assert.equal(await t.lockCount(), 2)
      assert.deepEqual(await t.locksRootedAt([id('D-B'), id('F-z.bin')]), [b])
      assert.deepEqual(await t.locksRootedAt([]), [])
      await t.putLock({ ...a, expiresAt: 9999 })
      assert.equal((await t.lock('urn:uuid:a'))?.expiresAt, 9999)
      assert.equal(await t.removeExpiredLocks(10), 1)
      assert.equal(await t.lock('urn:uuid:b'), undefined)
      await t.removeLock('urn:uuid:a')
      await t.removeLock('urn:uuid:a')
      assert.equal(await t.lockCount(), 0)
    })
  })

  describe(`${h.name}: files tables: change log`, () => {
    const populate = async (t: AsyncFilesTables) => {
      await t.addChange(change({ token: 1n, node: id('F-a.txt'), parent: id('D-Docs'), name: 'a.txt' }))
      await t.addChange(change({ token: 2n, node: id('D-B'), parent: id('D-Docs'), name: 'B', isDir: true }))
      await t.addChange(change({ token: 2n, node: id('F-a.txt'), parent: id('D-Docs'), name: 'a.txt', op: 'remove' }))
      await t.addChange(change({ token: 3n, node: id('F-z.bin'), parent: ROOT, name: 'z.bin' }))
      await t.addChange(change({ token: 4n, node: id('D-Docs'), parent: null, name: 'Docs', op: 'acl', isDir: true }))
      await t.addChange(
        change({ token: 5n, node: id('D-B'), parent: id('D-Docs'), name: 'B', isDir: true, createdToken: 2n }),
      )
    }
    const view = (rows: readonly FileChangeRow[]) => rows.map((r) => `${r.token}:${r.op}:${r.name}`)

    it('reads an account in token order, then insertion order, within a window', async () => {
      const { t } = await tree()
      await populate(t)
      assert.deepEqual(view(await t.changes({ account: true }, 0n, 10n, 100)), [
        '1:put:a.txt',
        '2:put:B',
        '2:remove:a.txt',
        '3:put:z.bin',
        '4:acl:Docs',
        '5:put:B',
      ])
      assert.deepEqual(view(await t.changes({ account: true }, 2n, 4n, 100)), ['3:put:z.bin', '4:acl:Docs'])
      assert.deepEqual(view(await t.changes({ account: true }, 0n, 10n, 2)), ['1:put:a.txt', '2:put:B'])
    })

    it('reads a directory: the rows whose parent it is and its own acl rows; fields round-trip', async () => {
      const { t } = await tree()
      await populate(t)
      assert.deepEqual(view(await t.changes({ dir: id('D-Docs') }, 0n, 10n, 100)), [
        '1:put:a.txt',
        '2:put:B',
        '2:remove:a.txt',
        '4:acl:Docs',
        '5:put:B',
      ])
      assert.deepEqual(view(await t.changes({ dir: ROOT }, 0n, 10n, 100)), ['3:put:z.bin'])
      assert.deepEqual(await t.changes({ dir: id('D-Docs') }, 4n, 5n, 10), [
        change({ token: 5n, node: id('D-B'), parent: id('D-Docs'), name: 'B', isDir: true, createdToken: 2n }),
      ])
      assert.deepEqual(await t.changes({ dir: id('D-Docs') }, 3n, 4n, 10), [
        change({ token: 4n, node: id('D-Docs'), parent: null, name: 'Docs', op: 'acl', isDir: true }),
      ])
    })

    it('trims the rows below a token and says how many', async () => {
      const { t } = await tree()
      await populate(t)
      assert.equal(await t.trimChanges(3n), 3)
      assert.equal((await t.changes({ account: true }, 0n, 10n, 100)).length, 3)
      assert.equal(await t.trimChanges(3n), 0)
    })
  })
}
