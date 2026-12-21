import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { BlobId } from 'haraka/core'
import { type FileNodeId, type FileQuery, foldName, ROOT_ID } from '#files'
import type { FileChangeRow, FileLockRow, FileNodeRow } from '#store'
import { MIGRATIONS, SqliteFilesTables } from '#store-sqlite'

const id = (s: string) => s as FileNodeId
const blob = (s: string) => s as BlobId
const ROOT = id(ROOT_ID)

function open(): { db: DatabaseSync; t: SqliteFilesTables } {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  for (const m of MIGRATIONS) db.exec(m)
  const t = new SqliteFilesTables(db)
  t.putNode(dir('', null, { id: ROOT, role: 'root', nameKey: '' }))
  return { db, t }
}

function dir(name: string, parent: string | null, over: Partial<FileNodeRow> = {}): FileNodeRow {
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

function file(name: string, parent: string, over: Partial<FileNodeRow> = {}): FileNodeRow {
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

/** root > Docs > (a.txt, B > c.txt); root > Trash; root > z.bin. */
function tree() {
  const x = open()
  x.t.putNode(dir('Docs', ROOT_ID))
  x.t.putNode(dir('Trash', ROOT_ID, { id: id('trash'), role: 'trash' }))
  x.t.putNode(file('a.txt', 'D-Docs'))
  x.t.putNode(dir('B', 'D-Docs'))
  x.t.putNode(file('c.txt', 'D-B', { blob: blob('b2'), size: 7 }))
  x.t.putNode(
    file('z.bin', ROOT_ID, { mediaType: 'application/octet-stream', size: 50, created: 3000, modified: 3000 }),
  )
  return x
}

describe('SqliteFilesTables: account row', () => {
  it('starts unseeded at token 0 and stores what the engine sets', () => {
    const { t } = open()
    assert.deepEqual(t.account(), { token: 0n, trimmedBelow: 1n, seeded: false, storage: 0, nodes: 0 })
    t.setAccount({ token: 2n ** 62n, trimmedBelow: 5n, seeded: true, storage: 123, nodes: 4 })
    assert.deepEqual(t.account(), { token: 2n ** 62n, trimmedBelow: 5n, seeded: true, storage: 123, nodes: 4 })
    t.setAccount({ token: 1n, trimmedBelow: 1n, seeded: false, storage: 0, nodes: 0 })
    assert.equal(t.account().seeded, false)
  })
})

describe('SqliteFilesTables: nodes', () => {
  it('round-trips every field of a file, a directory and a trashed top node', () => {
    const { t } = open()
    const trash = dir('Trash', ROOT_ID, { id: id('trash'), role: 'trash' })
    const f = file('a.txt', ROOT_ID, {
      executable: true,
      modseq: 2n ** 40n,
      createdToken: 3n,
      syncToken: 4n,
      trashed: { at: 99, parent: id('D-gone'), name: 'old.txt' },
    })
    t.putNode(trash)
    t.putNode(f)
    assert.deepEqual(t.node(f.id), f)
    assert.deepEqual(t.node(trash.id), trash)
    assert.equal(t.node(id('nope')), undefined)
  })

  it('replaces by id and keeps the ACL and subscription rows of the node', () => {
    const { t } = open()
    const d = dir('A', ROOT_ID)
    t.putNode(d)
    t.putAcl(d.id, 'u1', 'lr')
    t.putSubscription({ principal: 'u1', node: d.id, subscribed: true })
    t.putNode({ ...d, name: 'B', nameKey: 'b', modseq: 2n })
    assert.equal(t.node(d.id)?.name, 'B')
    assert.deepEqual(t.acl(d.id), [{ node: d.id, grantee: 'u1', rights: 'lr' }])
    assert.equal(t.subscriptions('u1').length, 1)
  })

  it('finds a live child by name key; a hidden row holds no name; a live duplicate is refused', () => {
    const { t } = open()
    t.putNode(dir('Docs', ROOT_ID))
    t.putNode(file('docs', ROOT_ID, { id: id('F-hidden'), state: 1 }))
    assert.equal(t.child(ROOT, 'docs')?.id, id('D-Docs'))
    assert.equal(t.child(ROOT, 'Docs'), undefined)
    assert.throws(() => t.putNode(file('DOCS', ROOT_ID, { id: id('F-dup') })), /UNIQUE/)
  })

  it('refuses a second live node with a role, a file without a blob and a missing parent', () => {
    const { t } = open()
    t.putNode(dir('Trash', ROOT_ID, { id: id('trash'), role: 'trash' }))
    assert.throws(() => t.putNode(dir('Trash2', ROOT_ID, { role: 'trash' })), /UNIQUE/)
    assert.throws(() => t.putNode({ ...file('a', ROOT_ID), blob: null }), /CHECK/)
    assert.throws(() => t.putNode(file('a', 'missing')), /FOREIGN KEY/)
  })

  it('pages live children in (name key, id) order from the last cursor and counts them', () => {
    const { t } = open()
    for (const n of ['b', 'a', 'c', 'D']) t.putNode(file(n, ROOT_ID))
    t.putNode(file('e', ROOT_ID, { state: 2 }))
    assert.deepEqual(
      t.children(ROOT, '', 3).map((n) => n.name),
      ['a', 'b', 'c'],
    )
    assert.deepEqual(
      t.children(ROOT, 'c\u0000F-c', 3).map((n) => n.name),
      ['D'],
    )
    assert.deepEqual(
      t.children(ROOT, 'c\u0000F-d', 3).map((n) => n.name),
      ['D'],
    )
    assert.deepEqual(t.children(ROOT, 'd\u0000F-D', 3), [])
    assert.equal(t.childCount(ROOT), 4)
    assert.equal(t.childCount(id('F-a')), 0)
  })
})

describe('SqliteFilesTables: tree reads', () => {
  it('finds the live directory of a role', () => {
    const { t } = tree()
    assert.equal(t.byRole('trash')?.id, id('trash'))
    assert.equal(t.byRole('root')?.id, ROOT)
    t.putNode(dir('Trash', ROOT_ID, { id: id('trash'), role: 'trash', state: 1 }))
    assert.equal(t.byRole('trash'), undefined)
  })

  it('lists ancestors root first, whatever the states, and nothing for an unknown id', () => {
    const { t } = tree()
    t.putNode(dir('B', 'D-Docs', { state: 1 }))
    assert.deepEqual(ids(t.ancestors(id('F-c.txt'))), [ROOT, id('D-Docs'), id('D-B'), id('F-c.txt')])
    assert.deepEqual(ids(t.ancestors(ROOT)), [ROOT])
    assert.deepEqual(t.ancestors(id('nope')), [])
  })

  it('lists a subtree parents first, in every state, up to the limit', () => {
    const { t } = tree()
    t.putNode(file('h.txt', 'D-Docs', { state: 2 }))
    assert.deepEqual(ids(t.subtree(id('D-Docs'), 100)), [
      id('D-Docs'),
      id('D-B'),
      id('F-a.txt'),
      id('F-h.txt'),
      id('F-c.txt'),
    ])
    assert.deepEqual(ids(t.subtree(id('D-Docs'), 2)), [id('D-Docs'), id('D-B')])
    assert.deepEqual(ids(t.subtree(id('F-z.bin'), 10)), [id('F-z.bin')])
    assert.deepEqual(t.subtree(id('nope'), 10), [])
  })

  it('finds live files by blob, scans every row by id and lists rows by state', () => {
    const { t } = tree()
    t.putNode(file('gone', ROOT_ID, { state: 1 }))
    t.putNode(file('held', ROOT_ID, { state: 2 }))
    assert.deepEqual(ids(t.byBlob(blob('b1'), 10)).sort(), [id('F-a.txt'), id('F-z.bin')])
    assert.equal(t.byBlob(blob('b1'), 1).length, 1)
    assert.deepEqual(ids(t.byState(1, 10)), [id('F-gone')])
    assert.deepEqual(ids(t.byState(2, 10)), [id('F-held')])
    assert.equal(t.byState(2, 0).length, 0)
    const all = t.scan('', 100)
    assert.deepEqual(ids(all), ids(all).toSorted())
    assert.equal(all.length, 9)
    assert.deepEqual(ids(t.scan(all[6]?.id as FileNodeId, 100)), ids(all.slice(7)))
    assert.equal(t.scan('', 3).length, 3)
  })

  it('lists the distinct blobs of rows in every state after a cursor', () => {
    const { t } = tree()
    t.putNode(file('gone', ROOT_ID, { state: 1, blob: blob('b0') }))
    t.putNode(file('held', ROOT_ID, { state: 2, blob: blob('b3') }))
    assert.deepEqual(t.blobs('', 10), ['b0', 'b1', 'b2', 'b3'])
    assert.deepEqual(t.blobs('b1', 10), ['b2', 'b3'])
    assert.deepEqual(t.blobs('', 2), ['b0', 'b1'])
  })

  it('lists live top nodes of trashed subtrees older than a time, oldest first', () => {
    const { t } = tree()
    const trashed = (name: string, at: number, over: Partial<FileNodeRow> = {}) =>
      file(name, 'trash', { trashed: { at, parent: ROOT, name }, ...over })
    t.putNode(trashed('new', 300))
    t.putNode(trashed('old', 100))
    t.putNode(trashed('mid', 200))
    t.putNode(trashed('hidden', 50, { state: 1 }))
    assert.deepEqual(ids(t.trashedBefore(250, 10)), [id('F-old'), id('F-mid')])
    assert.deepEqual(ids(t.trashedBefore(1000, 1)), [id('F-old')])
    assert.deepEqual(t.trashedBefore(100, 10), [])
  })

  it('removes a node with its ACL, subscription and lock rows, and refuses to orphan children', () => {
    const { t } = tree()
    t.putAcl(id('D-B'), 'u1', 'lr')
    t.putSubscription({ principal: 'u1', node: id('D-B'), subscribed: true })
    t.putLock(lock({ node: id('D-B') }))
    assert.throws(() => t.removeNode(id('D-B')), /FOREIGN KEY/)
    t.removeNode(id('F-c.txt'))
    t.removeNode(id('D-B'))
    assert.equal(t.node(id('D-B')), undefined)
    assert.deepEqual(t.acl(id('D-B')), [])
    assert.deepEqual(t.subscriptions('u1'), [])
    assert.equal(t.lock('urn:uuid:1'), undefined)
  })
})

describe('SqliteFilesTables: search', () => {
  const found = (t: SqliteFilesTables, q: FileQuery, after: FileNodeId | '' = '', limit = 100) =>
    ids(t.search(q, after, limit).rows).filter((i) => i !== ROOT)

  it('returns live rows by ascending id and pages with a cursor', () => {
    const { t } = tree()
    t.putNode(file('gone', ROOT_ID, { state: 1 }))
    t.putNode(file('held', ROOT_ID, { state: 2 }))
    const all = found(t, query())
    assert.deepEqual(all, [...all].sort())
    assert.ok(!all.includes(id('F-gone')) && !all.includes(id('F-held')))
    const first = t.search(query(), '', 2)
    assert.equal(first.rows.length, 2)
    assert.equal(first.last, first.rows[1]?.id)
    const rest = t.search(query(), first.last as FileNodeId, 100)
    assert.equal(rest.last, null)
    assert.deepEqual([...ids(first.rows), ...ids(rest.rows)], ids(t.search(query(), '', 100).rows))
    assert.equal(t.search(query(), '', 100).last, null)
  })

  it('narrows by the plain conditions of a filter, alone or inside AND', () => {
    const { t } = tree()
    const only = (filter: FileQuery['filter']) => found(t, query({ filter }))
    assert.deepEqual(only({ parentId: id('D-Docs') }), [id('D-B'), id('F-a.txt')])
    assert.deepEqual(only({ isTopLevel: true, nodeType: 'file' }), [id('F-z.bin')])
    assert.deepEqual(only({ isTopLevel: false, nodeType: 'file' }), [id('F-a.txt'), id('F-c.txt')])
    assert.deepEqual(only({ nodeType: 'directory', parentId: id('D-Docs') }), [id('D-B')])
    assert.deepEqual(only({ role: 'trash' }), [id('trash')])
    assert.deepEqual(only({ hasAnyRole: true }), [id('trash')])
    assert.equal(only({ hasAnyRole: false }).includes(id('trash')), false)
    assert.deepEqual(only({ blobId: blob('b2') }), [id('F-c.txt')])
    assert.deepEqual(only({ isExecutable: true }), [])
    assert.equal(only({ isExecutable: false }).length, 6)
    assert.deepEqual(only({ createdAfter: 3000 }), [id('F-z.bin')])
    assert.equal(only({ createdAfter: 3001 }).length, 0)
    assert.equal(only({ createdBefore: 3000 }).length, 5)
    assert.deepEqual(only({ modifiedAfter: 3000 }), [id('F-z.bin')])
    assert.equal(only({ modifiedBefore: 1000 }).length, 0)
    assert.deepEqual(only({ accessedAfter: 1001 }), [])
    assert.equal(only({ accessedBefore: 1001 }).length, 6)
    assert.deepEqual(only({ nodeType: 'file', minSize: 7, maxSize: 50 }), [id('F-c.txt')])
    assert.deepEqual(
      only({ operator: 'AND', conditions: [{ nodeType: 'file' }, { operator: 'AND', conditions: [{ minSize: 50 }] }] }),
      [id('F-z.bin')],
    )
  })

  it('leaves OR, NOT and the text conditions to the engine: a superset comes back', () => {
    const { t } = tree()
    const everything = found(t, query())
    assert.deepEqual(
      found(t, query({ filter: { operator: 'OR', conditions: [{ role: 'trash' }, { minSize: 50 }] } })),
      everything,
    )
    assert.deepEqual(found(t, query({ filter: { operator: 'NOT', conditions: [{ role: 'trash' }] } })), everything)
    assert.deepEqual(
      found(t, query({ filter: { name: 'a.txt', nameMatch: '*', text: 'a', mediaType: 'x' } })),
      everything,
    )
  })

  it('keeps to the subtrees of a scope, the nodes they start at included', () => {
    const { t } = tree()
    assert.deepEqual(found(t, query({ scope: [id('D-B')] })), [id('D-B'), id('F-c.txt')])
    assert.deepEqual(found(t, query({ scope: [id('F-z.bin'), id('D-B')] })), [id('D-B'), id('F-c.txt'), id('F-z.bin')])
    assert.deepEqual(found(t, query({ scope: [] })), [])
    assert.deepEqual(found(t, query({ scope: [id('D-Docs')], filter: { nodeType: 'file' } })), [
      id('F-a.txt'),
      id('F-c.txt'),
    ])
  })
})

describe('SqliteFilesTables: ACL, subscriptions, locks', () => {
  it('sets, replaces and removes ACL entries; aclFor finds the entries of any grantee', () => {
    const { t } = tree()
    t.putAcl(id('D-Docs'), 'u1', 'lr')
    t.putAcl(id('D-Docs'), 'u2', 'lrwix')
    t.putAcl(id('D-B'), 'u1', 'lrwixa')
    t.putAcl(id('D-Docs'), 'u1', 'lrw')
    assert.deepEqual(t.acl(id('D-Docs')), [
      { node: id('D-Docs'), grantee: 'u1', rights: 'lrw' },
      { node: id('D-Docs'), grantee: 'u2', rights: 'lrwix' },
    ])
    assert.deepEqual(
      t
        .aclFor(['u1', 'anyone'])
        .map((a) => `${a.node}:${a.grantee}:${a.rights}`)
        .sort(),
      ['D-B:u1:lrwixa', 'D-Docs:u1:lrw'],
    )
    assert.deepEqual(t.aclFor([]), [])
    t.putAcl(id('D-Docs'), 'u1', null)
    t.putAcl(id('D-Docs'), 'nobody', null)
    assert.deepEqual(
      t.acl(id('D-Docs')).map((a) => a.grantee),
      ['u2'],
    )
  })

  it('keeps a subscription per principal and node, and an unsubscribed row', () => {
    const { t } = tree()
    t.putSubscription({ principal: 'u1', node: id('D-Docs'), subscribed: true })
    t.putSubscription({ principal: 'u1', node: id('D-B'), subscribed: false })
    t.putSubscription({ principal: 'u2', node: id('D-B'), subscribed: true })
    t.putSubscription({ principal: 'u1', node: id('D-Docs'), subscribed: false })
    assert.deepEqual(t.subscriptions('u1'), [
      { principal: 'u1', node: id('D-B'), subscribed: false },
      { principal: 'u1', node: id('D-Docs'), subscribed: false },
    ])
    assert.equal(t.subscriptions('u3').length, 0)
  })

  it('stores locks and finds those rooted at nodes, expired or not', () => {
    const { t } = tree()
    const a = lock({ token: 'urn:uuid:a', node: id('F-a.txt'), owner: null })
    const b = lock({ token: 'urn:uuid:b', node: id('D-B'), infinite: true, expiresAt: 10 })
    t.putLock(a)
    t.putLock(b)
    assert.deepEqual(t.lock('urn:uuid:a'), a)
    assert.deepEqual(t.lock('urn:uuid:b'), b)
    assert.equal(t.lock('urn:uuid:c'), undefined)
    assert.equal(t.lockCount(), 2)
    assert.deepEqual(t.locksRootedAt([id('D-B'), id('F-z.bin')]), [b])
    assert.deepEqual(t.locksRootedAt([]), [])
    t.putLock({ ...a, expiresAt: 9999 })
    assert.equal(t.lock('urn:uuid:a')?.expiresAt, 9999)
    assert.equal(t.removeExpiredLocks(10), 1)
    assert.equal(t.lock('urn:uuid:b'), undefined)
    t.removeLock('urn:uuid:a')
    t.removeLock('urn:uuid:a')
    assert.equal(t.lockCount(), 0)
  })
})

describe('SqliteFilesTables: change log', () => {
  const populate = (t: SqliteFilesTables) => {
    t.addChange(change({ token: 1n, node: id('F-a.txt'), parent: id('D-Docs'), name: 'a.txt' }))
    t.addChange(change({ token: 2n, node: id('D-B'), parent: id('D-Docs'), name: 'B', isDir: true }))
    t.addChange(change({ token: 2n, node: id('F-a.txt'), parent: id('D-Docs'), name: 'a.txt', op: 'remove' }))
    t.addChange(change({ token: 3n, node: id('F-z.bin'), parent: ROOT, name: 'z.bin' }))
    t.addChange(change({ token: 4n, node: id('D-Docs'), parent: null, name: 'Docs', op: 'acl', isDir: true }))
    t.addChange(change({ token: 5n, node: id('D-B'), parent: id('D-Docs'), name: 'B', isDir: true, createdToken: 2n }))
  }
  const view = (rows: readonly FileChangeRow[]) => rows.map((r) => `${r.token}:${r.op}:${r.name}`)

  it('reads an account in token order, then insertion order, within a window', () => {
    const { t } = tree()
    populate(t)
    assert.deepEqual(view(t.changes({ account: true }, 0n, 10n, 100)), [
      '1:put:a.txt',
      '2:put:B',
      '2:remove:a.txt',
      '3:put:z.bin',
      '4:acl:Docs',
      '5:put:B',
    ])
    assert.deepEqual(view(t.changes({ account: true }, 2n, 4n, 100)), ['3:put:z.bin', '4:acl:Docs'])
    assert.deepEqual(view(t.changes({ account: true }, 0n, 10n, 2)), ['1:put:a.txt', '2:put:B'])
  })

  it('reads a directory: the rows whose parent it is and its own acl rows; fields round-trip', () => {
    const { t } = tree()
    populate(t)
    assert.deepEqual(view(t.changes({ dir: id('D-Docs') }, 0n, 10n, 100)), [
      '1:put:a.txt',
      '2:put:B',
      '2:remove:a.txt',
      '4:acl:Docs',
      '5:put:B',
    ])
    assert.deepEqual(view(t.changes({ dir: ROOT }, 0n, 10n, 100)), ['3:put:z.bin'])
    assert.deepEqual(t.changes({ dir: id('D-Docs') }, 4n, 5n, 10), [
      change({ token: 5n, node: id('D-B'), parent: id('D-Docs'), name: 'B', isDir: true, createdToken: 2n }),
    ])
    assert.deepEqual(t.changes({ dir: id('D-Docs') }, 3n, 4n, 10), [
      change({ token: 4n, node: id('D-Docs'), parent: null, name: 'Docs', op: 'acl', isDir: true }),
    ])
  })

  it('trims the rows below a token and says how many', () => {
    const { t } = tree()
    populate(t)
    assert.equal(t.trimChanges(3n), 3)
    assert.equal(t.changes({ account: true }, 0n, 10n, 100).length, 3)
    assert.equal(t.trimChanges(3n), 0)
  })
})

describe('SqliteFilesTables: atomic and reconnect', () => {
  it('undoes the writes of a failed unit, also in a nested one, and keeps the rest', () => {
    const { t } = tree()
    assert.equal(
      t.atomic(() => {
        t.putNode(file('kept', ROOT_ID))
        assert.throws(() =>
          t.atomic(() => {
            t.putNode(file('undone', ROOT_ID))
            throw new Error('inner')
          }),
        )
        return 7
      }),
      7,
    )
    assert.ok(t.child(ROOT, 'kept'))
    assert.equal(t.child(ROOT, 'undone'), undefined)
    assert.throws(() =>
      t.atomic(() => {
        t.putNode(file('outer', ROOT_ID))
        throw new Error('outer')
      }),
    )
    assert.equal(t.child(ROOT, 'outer'), undefined)
  })

  it('serves a new connection after reconnect', () => {
    const { db, t } = tree()
    const next = new DatabaseSync(':memory:')
    for (const m of MIGRATIONS) next.exec(m)
    t.reconnect(next)
    assert.equal(t.account().nodes, 0)
    assert.equal(t.node(id('D-Docs')), undefined)
    db.close()
  })
})
