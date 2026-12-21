import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BlobId, PrincipalId } from 'haraka/core'
import type { FileNodeId, FileQuery } from 'haraka-suite/files'
import {
  type FileChangeRow,
  type FileLockRow,
  type FileNodeRow,
  type FilesStep,
  filesTables as t,
} from 'haraka-suite/store'

/** What a tables implementation under test hands the kit: one fresh, empty account per call. */
export interface FilesTablesHarness {
  readonly name: string
  open(): Promise<FilesTablesInstance>
}

export interface FilesTablesInstance {
  /**
   * Runs the step as the engine's runner does: synchronous tables inside `atomic`, asynchronous ones inside one SQL
   * transaction. A step that throws leaves no write behind.
   */
  run<T>(step: () => FilesStep<T>): Promise<T>
  destroy(): Promise<void>
}

const id = (s: string) => s as FileNodeId
const blob = (c: string) => c.repeat(64) as BlobId
const ROOT = id('root')

/** A row with every field set; tests override what they look at. */
export function nodeRow(over: Omit<Partial<FileNodeRow>, 'id'> & { readonly id: string }): FileNodeRow {
  const name = over.name ?? over.id
  return {
    parent: ROOT,
    name,
    nameKey: name.toLowerCase(),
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
    id: id(over.id),
  }
}

const file = (over: Omit<Partial<FileNodeRow>, 'id'> & { readonly id: string }) =>
  nodeRow({ type: 'file', blob: blob('a'), size: 3, mediaType: 'text/plain', ...over })

const rootRow = nodeRow({ id: 'root', parent: null, name: '', nameKey: '', role: 'root' })
const trashRow = nodeRow({ id: 'trash', name: 'Trash', role: 'trash' })

const lock = (over: Partial<FileLockRow> & { readonly token: string }): FileLockRow => ({
  node: id('d1'),
  principal: 'p1' as PrincipalId,
  owner: null,
  infinite: false,
  expiresAt: 10_000,
  created: 1000,
  ...over,
})

const change = (over: Partial<FileChangeRow> & { readonly token: bigint }): FileChangeRow => ({
  node: id('f1'),
  parent: id('d1'),
  name: 'b.txt',
  op: 'put',
  isDir: false,
  createdToken: over.token,
  ...over,
})

function* putAll(rows: readonly FileNodeRow[]): FilesStep<void> {
  for (const row of rows) yield* t.putNode(row)
}

const ids = (rows: readonly { readonly id: string }[]) => rows.map((r) => r.id)

/**
 * root
 * ├─ Trash (role trash)
 * └─ Docs d1 ─┬─ A.txt f2 (blob b) ─ b.txt f1 (blob a) ─ Pics d2 ── deep.png f3 (blob a)
 */
const TREE: readonly FileNodeRow[] = [
  rootRow,
  trashRow,
  nodeRow({ id: 'd1', name: 'Docs' }),
  nodeRow({ id: 'd2', name: 'Pics', parent: id('d1') }),
  file({ id: 'f1', name: 'b.txt', parent: id('d1') }),
  file({ id: 'f2', name: 'A.txt', parent: id('d1'), blob: blob('b'), size: 5 }),
  file({ id: 'f3', name: 'deep.png', parent: id('d2') }),
]

/**
 * The `FilesTables` contract (store/core/files-tables.ts), call by call. A driver passes it before the engine runs on
 * it: the engine owns the rules, so the kit checks only what a table must do. Every test opens its own account.
 */
export function filesTablesTests(h: FilesTablesHarness): void {
  async function scenario(rows: readonly FileNodeRow[], fn: (run: FilesTablesInstance['run']) => Promise<void>) {
    const inst = await h.open()
    try {
      if (rows.length) await inst.run(() => putAll(rows))
      await fn((step) => inst.run(step))
    } finally {
      await inst.destroy()
    }
  }

  describe(`${h.name} files tables: account row and atomic units`, () => {
    it('undoes a trim of the change log with the unit that throws', () =>
      scenario([], async (run) => {
        await run(() => t.addChange(change({ token: 1n })))
        await assert.rejects(
          run(function* () {
            yield* t.trimChanges(5n)
            throw new Error('boom')
          }),
          /boom/,
        )
        assert.equal((await run(() => t.changes({ account: true }, 0n, 9n, 10))).length, 1)
      }))

    it('starts unseeded with the log untrimmed', () =>
      scenario([], async (run) => {
        assert.deepEqual(await run(() => t.account()), {
          token: 0n,
          trimmedBelow: 1n,
          seeded: false,
          storage: 0,
          nodes: 0,
        })
      }))

    it('stores the account row, 63-bit tokens and big byte counts included', () =>
      scenario([], async (run) => {
        const row = { token: 2n ** 62n + 5n, trimmedBelow: 3n, seeded: true, storage: 9_000_000_000, nodes: 4 }
        await run(() => t.setAccount(row))
        assert.deepEqual(await run(() => t.account()), row)
      }))

    it('undoes every write of a unit that throws and keeps those of a unit that returns', () =>
      scenario([rootRow], async (run) => {
        await assert.rejects(
          run(function* () {
            yield* t.putNode(nodeRow({ id: 'gone' }))
            yield* t.putNode({ ...rootRow, name: 'Changed' })
            yield* t.trimChanges(99n)
            yield* t.putAcl(id('root'), 'p1', 'lr')
            yield* t.putSubscription({ principal: 'p1', node: ROOT, subscribed: true })
            yield* t.putLock(lock({ token: 'urn:uuid:gone', node: ROOT }))
            yield* t.addChange(change({ token: 1n }))
            yield* t.setAccount({ token: 77n, trimmedBelow: 1n, seeded: true, storage: 1, nodes: 1 })
            throw new Error('boom')
          }),
          /boom/,
        )
        assert.equal(await run(() => t.node(id('gone'))), undefined)
        assert.deepEqual(await run(() => t.acl(ROOT)), [])
        assert.deepEqual(await run(() => t.subscriptions('p1')), [])
        assert.equal(await run(() => t.lockCount()), 0)
        assert.deepEqual(await run(() => t.changes({ account: true }, 0n, 100n, 10)), [])
        assert.equal((await run(() => t.account())).token, 0n)
        assert.equal(await run(() => t.childCount(ROOT)), 0)
        assert.equal((await run(() => t.node(ROOT)))?.name, '')
        await run(function* () {
          yield* t.putNode(nodeRow({ id: 'kept' }))
          yield* t.setAccount({ token: 1n, trimmedBelow: 1n, seeded: true, storage: 0, nodes: 1 })
        })
        assert.equal((await run(() => t.child(ROOT, 'kept')))?.id, 'kept')
        assert.equal((await run(() => t.account())).token, 1n)
      }))
  })

  describe(`${h.name} files tables: nodes`, () => {
    it('returns a row exactly as stored, in any state, and nothing for an unknown id', () =>
      scenario(TREE, async (run) => {
        const row = file({
          id: 'x1',
          name: 'Ünï.txt',
          nameKey: 'ünï.txt',
          parent: id('d2'),
          executable: true,
          trashed: { at: 5000, parent: id('d1'), name: 'old.txt' },
          modseq: 2n ** 60n,
          createdToken: 3n,
          syncToken: 4n,
          accessed: 1234,
          changed: 1235,
          created: 1,
          modified: 2,
          mediaType: 'application/x-foo',
          size: 2 ** 40,
        })
        await run(() => putAll([row]))
        assert.deepEqual(await run(() => t.node(id('x1'))), row)
        const hidden = { ...row, state: 1 as const, trashed: null }
        await run(() => putAll([hidden]))
        assert.deepEqual(await run(() => t.node(id('x1'))), hidden)
        await run(() => t.removeNode(id('x1')))
        assert.equal(await run(() => t.node(id('x1'))), undefined)
        assert.equal(await run(() => t.node(id('nope'))), undefined)
        await run(() => t.removeNode(id('nope')))
      }))

    it('finds a live child by its name key, and follows a row that is renamed or moved', () =>
      scenario(TREE, async (run) => {
        assert.equal((await run(() => t.child(id('d1'), 'a.txt')))?.id, 'f2')
        assert.equal(await run(() => t.child(id('d1'), 'A.txt')), undefined)
        assert.equal(await run(() => t.child(id('d2'), 'a.txt')), undefined)
        assert.equal(await run(() => t.child(id('f1'), 'x')), undefined)
        await run(() => putAll([file({ id: 'f2', name: 'Z.txt', parent: id('d2'), blob: blob('b'), size: 5 })]))
        assert.equal(await run(() => t.child(id('d1'), 'a.txt')), undefined)
        assert.equal((await run(() => t.child(id('d2'), 'z.txt')))?.id, 'f2')
        assert.equal(await run(() => t.childCount(id('d1'))), 2)
      }))

    it('lists live children in (name key, id) order after a cursor, and counts them', () =>
      scenario(TREE, async (run) => {
        assert.deepEqual(ids(await run(() => t.children(id('d1'), '', 10))), ['f2', 'f1', 'd2'])
        assert.deepEqual(ids(await run(() => t.children(id('d1'), '', 2))), ['f2', 'f1'])
        assert.deepEqual(ids(await run(() => t.children(id('d1'), 'b.txt\u0000f1', 10))), ['d2'])
        assert.deepEqual(ids(await run(() => t.children(id('d1'), 'b.txt\u0000f0', 1))), ['f1'])
        assert.deepEqual(await run(() => t.children(id('d1'), 'z', 10)), [])
        assert.equal(await run(() => t.childCount(id('d1'))), 3)
        assert.equal(await run(() => t.childCount(id('f1'))), 0)
        assert.deepEqual(await run(() => t.children(id('f1'), '', 10)), [])
        await run(() => putAll([file({ id: 'f9', name: 'b.txt', nameKey: 'b.txt', parent: id('d2') })]))
        assert.deepEqual(ids(await run(() => t.children(id('d2'), '', 10))), ['f9', 'f3'])
      }))

    it('orders equal name keys by id', () =>
      scenario(
        [rootRow, nodeRow({ id: 'd1' }), file({ id: 'a', parent: id('d1'), name: 'x', nameKey: 'x1' })],
        async (run) => {
          await run(() => putAll([file({ id: 'b', parent: id('d1'), name: 'y', nameKey: 'x2' })]))
          await run(() => putAll([file({ id: 'c', parent: id('d1'), name: 'w', nameKey: 'x0' })]))
          assert.deepEqual(ids(await run(() => t.children(id('d1'), '', 10))), ['c', 'a', 'b'])
        },
      ))

    it('refuses a second live row with a sibling’s name key and lets a hidden row keep the name', () =>
      scenario(TREE, async (run) => {
        await assert.rejects(
          run(() => putAll([file({ id: 'dup', name: 'A.TXT', nameKey: 'a.txt', parent: id('d1') })])),
        )
        assert.equal(await run(() => t.node(id('dup'))), undefined)
        await run(() => putAll([file({ id: 'hid', name: 'A.txt', nameKey: 'a.txt', parent: id('d1'), state: 1 })]))
        await run(() => putAll([file({ id: 'held', name: 'A.txt', nameKey: 'a.txt', parent: id('d1'), state: 2 })]))
        assert.equal((await run(() => t.child(id('d1'), 'a.txt')))?.id, 'f2')
        assert.equal(await run(() => t.childCount(id('d1'))), 3)
        await run(() => putAll([file({ id: 'f2', name: 'A.txt', nameKey: 'a.txt', parent: id('d1'), state: 1 })]))
        assert.equal(await run(() => t.child(id('d1'), 'a.txt')), undefined)
        await run(() => putAll([file({ id: 'new', name: 'A.txt', nameKey: 'a.txt', parent: id('d1') })]))
        assert.equal((await run(() => t.child(id('d1'), 'a.txt')))?.id, 'new')
      }))

    it('refuses a second live holder of a role and finds the live holder', () =>
      scenario(TREE, async (run) => {
        await assert.rejects(run(() => putAll([nodeRow({ id: 'trash2', name: 'Other', role: 'trash' })])))
        assert.equal((await run(() => t.byRole('trash')))?.id, 'trash')
        assert.equal((await run(() => t.byRole('root')))?.id, 'root')
        await run(() => putAll([{ ...trashRow, state: 1 }]))
        assert.equal(await run(() => t.byRole('trash')), undefined)
        await run(() => putAll([nodeRow({ id: 'trash2', name: 'Other', role: 'trash' })]))
        assert.equal((await run(() => t.byRole('trash')))?.id, 'trash2')
      }))

    it('gives the chain from the root to the node in any state, and nothing for an unknown id', () =>
      scenario(TREE, async (run) => {
        assert.deepEqual(ids(await run(() => t.ancestors(id('f3')))), ['root', 'd1', 'd2', 'f3'])
        assert.deepEqual(ids(await run(() => t.ancestors(ROOT))), ['root'])
        assert.deepEqual(await run(() => t.ancestors(id('nope'))), [])
        await run(() => putAll([{ ...(TREE[3] as FileNodeRow), state: 1 }]))
        assert.deepEqual(ids(await run(() => t.ancestors(id('f3')))), ['root', 'd1', 'd2', 'f3'])
      }))

    it('gives a node and everything beneath it, parents first, bounded by the limit', () =>
      scenario(TREE, async (run) => {
        const all = ids(await run(() => t.subtree(ROOT, 100)))
        assert.deepEqual([...all].sort(), ['d1', 'd2', 'f1', 'f2', 'f3', 'root', 'trash'])
        for (const row of await run(() => t.subtree(ROOT, 100)))
          if (row.parent !== null) assert.ok(all.indexOf(row.parent) < all.indexOf(row.id), row.id)
        assert.deepEqual([...ids(await run(() => t.subtree(id('d1'), 100)))].sort(), ['d1', 'd2', 'f1', 'f2', 'f3'])
        assert.deepEqual(ids(await run(() => t.subtree(id('f1'), 100))), ['f1'])
        assert.equal((await run(() => t.subtree(ROOT, 3))).length, 3)
        assert.deepEqual(await run(() => t.subtree(id('nope'), 10)), [])
        await run(() => putAll([file({ id: 'h1', name: 'h', parent: id('d2'), state: 1 })]))
        assert.ok(ids(await run(() => t.subtree(id('d2'), 100))).includes('h1'))
        await run(() => putAll([file({ id: 'h0', name: 'h', parent: id('d2'), state: 2 })]))
        assert.deepEqual(ids(await run(() => t.subtree(id('d2'), 100))), ['d2', 'f3', 'h0', 'h1'])
      }))

    it('finds live files by blob, in id order, bounded', () =>
      scenario(TREE, async (run) => {
        await run(() => putAll([file({ id: 'f0', name: 'gone', parent: id('d2'), state: 1 })]))
        assert.deepEqual(ids(await run(() => t.byBlob(blob('a'), 10))), ['f1', 'f3'])
        assert.deepEqual(ids(await run(() => t.byBlob(blob('a'), 1))), ['f1'])
        assert.deepEqual(ids(await run(() => t.byBlob(blob('b'), 10))), ['f2'])
        assert.deepEqual(await run(() => t.byBlob(blob('c'), 10)), [])
      }))

    it('removes a row with its ACL, subscription and lock rows and leaves the rest', () =>
      scenario(TREE, async (run) => {
        await run(function* () {
          yield* t.putAcl(id('d1'), 'p1', 'lr')
          yield* t.putAcl(id('d2'), 'p1', 'lrw')
          yield* t.putSubscription({ principal: 'p1', node: id('d1'), subscribed: true })
          yield* t.putSubscription({ principal: 'p1', node: id('d2'), subscribed: true })
          yield* t.putLock(lock({ token: 'urn:uuid:1', node: id('d1') }))
          yield* t.putLock(lock({ token: 'urn:uuid:2', node: id('d2') }))
        })
        await run(() => t.removeNode(id('d1')))
        assert.equal(await run(() => t.node(id('d1'))), undefined)
        assert.equal(await run(() => t.child(ROOT, 'docs')), undefined)
        assert.deepEqual(await run(() => t.acl(id('d1'))), [])
        assert.deepEqual(
          (await run(() => t.subscriptions('p1'))).map((s) => s.node),
          ['d2'],
        )
        assert.deepEqual(
          (await run(() => t.locksRootedAt([id('d1'), id('d2')]))).map((l) => l.token),
          ['urn:uuid:2'],
        )
        assert.equal((await run(() => t.acl(id('d2'))))[0]?.rights, 'lrw')
        assert.ok(await run(() => t.node(id('f1'))))
      }))
  })

  describe(`${h.name} files tables: scans`, () => {
    it('lists live rows for a query in id order with a resumable cursor, without the root', () =>
      scenario(TREE, async (run) => {
        const q: FileQuery = { filter: null, sort: [], depth: null }
        await run(() => putAll([file({ id: 'h1', name: 'h', parent: id('d2'), state: 1 })]))
        const page = await run(() => t.search(q, '', 100))
        assert.deepEqual(ids(page.rows), ['d1', 'd2', 'f1', 'f2', 'f3', 'trash'])
        assert.equal(page.last, null)
        const seen: string[] = []
        for (let after = '' as FileNodeId | ''; ; ) {
          const step = await run(() => t.search(q, after, 2))
          seen.push(...ids(step.rows))
          if (step.last === null) break
          after = step.last
        }
        assert.deepEqual(seen, ['d1', 'd2', 'f1', 'f2', 'f3', 'trash'])
      }))

    it('limits a query to the subtrees of its scope and the nodes of its scopeNodes', () =>
      scenario(TREE, async (run) => {
        const sub = await run(() => t.search({ filter: null, sort: [], depth: null, scope: [id('d2')] }, '', 100))
        assert.deepEqual(ids(sub.rows), ['d2', 'f3'])
        const nodes = await run(() =>
          t.search({ filter: null, sort: [], depth: null, scope: [id('d2')], scopeNodes: [ROOT, id('d1')] }, '', 100),
        )
        assert.deepEqual(ids(nodes.rows), ['d1', 'd2', 'f3'])
        const only = await run(() => t.search({ filter: null, sort: [], depth: null, scopeNodes: [id('f1')] }, '', 100))
        assert.deepEqual(ids(only.rows), ['f1'])
        const none = await run(() => t.search({ filter: null, sort: [], depth: null, scope: [] }, '', 100))
        assert.deepEqual(none.rows, [])
      }))

    it('scans every row in every state by id, and picks rows by state', () =>
      scenario(TREE, async (run) => {
        await run(() =>
          putAll([
            file({ id: 'h1', name: 'h', parent: id('d2'), state: 1 }),
            file({ id: 'h2', name: 'h', parent: id('d2'), state: 2 }),
            file({ id: 'h3', name: 'i', parent: id('d2'), state: 1 }),
          ]),
        )
        assert.deepEqual(ids(await run(() => t.scan('', 100))), [
          'd1',
          'd2',
          'f1',
          'f2',
          'f3',
          'h1',
          'h2',
          'h3',
          'root',
          'trash',
        ])
        assert.deepEqual(ids(await run(() => t.scan(id('f2'), 3))), ['f3', 'h1', 'h2'])
        assert.deepEqual(ids(await run(() => t.byState(1, 10))), ['h1', 'h3'])
        assert.deepEqual(ids(await run(() => t.byState(1, 1))), ['h1'])
        assert.deepEqual(ids(await run(() => t.byState(2, 10))), ['h2'])
      }))

    it('finds the live tops of trashed subtrees older than a time, oldest first', () =>
      scenario(TREE, async (run) => {
        const trashed = (n: string, at: number, extra: Partial<FileNodeRow> = {}) =>
          file({ id: n, name: n, parent: id('trash'), trashed: { at, parent: id('d1'), name: n }, ...extra })
        await run(() =>
          putAll([
            trashed('t3', 300),
            trashed('t1', 100),
            trashed('t2', 200),
            trashed('t4', 100),
            trashed('t5', 50, { state: 1 }),
          ]),
        )
        assert.deepEqual(ids(await run(() => t.trashedBefore(250, 10))), ['t1', 't4', 't2'])
        assert.deepEqual(ids(await run(() => t.trashedBefore(250, 2))), ['t1', 't4'])
        assert.deepEqual(await run(() => t.trashedBefore(100, 10)), [])
      }))

    it('gives the distinct blob ids of rows in every state in order after a cursor', () =>
      scenario(TREE, async (run) => {
        await run(() =>
          putAll([
            file({ id: 'h1', name: 'h', parent: id('d2'), state: 1, blob: blob('d') }),
            file({ id: 'h2', name: 'i', parent: id('d2'), state: 2, blob: blob('c') }),
          ]),
        )
        assert.deepEqual(await run(() => t.blobs('', 10)), [blob('a'), blob('b'), blob('c'), blob('d')])
        assert.deepEqual(await run(() => t.blobs(blob('a'), 2)), [blob('b'), blob('c')])
        assert.deepEqual(await run(() => t.blobs(blob('d'), 2)), [])
      }))
  })

  describe(`${h.name} files tables: ACL, subscriptions and locks`, () => {
    it('keeps one entry per node and grantee, replaces it and removes it with a null', () =>
      scenario(TREE, async (run) => {
        await run(function* () {
          yield* t.putAcl(id('d1'), 'p2', 'lr')
          yield* t.putAcl(id('d1'), 'anyone', 'l')
          yield* t.putAcl(id('d2'), 'p2', 'lrw')
          yield* t.putAcl(id('d1'), 'p2', 'lrwi')
        })
        assert.deepEqual(await run(() => t.acl(id('d1'))), [
          { node: 'd1', grantee: 'anyone', rights: 'l' },
          { node: 'd1', grantee: 'p2', rights: 'lrwi' },
        ])
        assert.deepEqual(await run(() => t.aclFor(['p2'])), [
          { node: 'd1', grantee: 'p2', rights: 'lrwi' },
          { node: 'd2', grantee: 'p2', rights: 'lrw' },
        ])
        assert.deepEqual((await run(() => t.aclFor(['p2', 'anyone']))).length, 3)
        assert.deepEqual(await run(() => t.aclFor([])), [])
        await run(function* () {
          yield* t.putAcl(id('d1'), 'p2', null)
          yield* t.putAcl(id('d1'), 'nobody', null)
          yield* t.putAcl(id('f1'), 'p9', null)
        })
        assert.deepEqual(
          (await run(() => t.acl(id('d1')))).map((e) => e.grantee),
          ['anyone'],
        )
        assert.deepEqual(await run(() => t.acl(id('f1'))), [])
      }))

    it('keeps a subscription per principal and node, a false one included', () =>
      scenario(TREE, async (run) => {
        await run(function* () {
          yield* t.putSubscription({ principal: 'p2', node: id('d1'), subscribed: true })
          yield* t.putSubscription({ principal: 'p2', node: id('d2'), subscribed: true })
          yield* t.putSubscription({ principal: 'p3', node: id('d1'), subscribed: true })
          yield* t.putSubscription({ principal: 'p2', node: id('d1'), subscribed: false })
        })
        assert.deepEqual(await run(() => t.subscriptions('p2')), [
          { principal: 'p2', node: 'd1', subscribed: false },
          { principal: 'p2', node: 'd2', subscribed: true },
        ])
        assert.equal((await run(() => t.subscriptions('p3'))).length, 1)
        assert.deepEqual(await run(() => t.subscriptions('p4')), [])
      }))

    it('stores locks by token and finds those rooted at nodes, expired ones included', () =>
      scenario(TREE, async (run) => {
        const a = lock({
          token: 'urn:uuid:a',
          node: id('d1'),
          infinite: true,
          owner: '<D:href>x</D:href>',
          expiresAt: 5000,
        })
        const b = lock({ token: 'urn:uuid:b', node: id('f1'), expiresAt: 1500 })
        await run(function* () {
          yield* t.putLock(a)
          yield* t.putLock(b)
        })
        assert.deepEqual(await run(() => t.lock('urn:uuid:a')), a)
        assert.equal(await run(() => t.lock('urn:uuid:nope')), undefined)
        assert.equal(await run(() => t.lockCount()), 2)
        assert.deepEqual(
          (await run(() => t.locksRootedAt([id('d1'), id('f1')]))).map((l) => l.token),
          ['urn:uuid:a', 'urn:uuid:b'],
        )
        assert.deepEqual(
          (await run(() => t.locksRootedAt([id('f1')]))).map((l) => l.token),
          ['urn:uuid:b'],
        )
        assert.deepEqual(await run(() => t.locksRootedAt([])), [])
        await run(() => t.putLock({ ...b, expiresAt: 9000 }))
        assert.equal((await run(() => t.lock('urn:uuid:b')))?.expiresAt, 9000)
        assert.equal(await run(() => t.lockCount()), 2)
      }))

    it('removes a lock, and the locks that expired by a time', () =>
      scenario(TREE, async (run) => {
        await run(function* () {
          yield* t.putLock(lock({ token: 'urn:uuid:a', expiresAt: 1000 }))
          yield* t.putLock(lock({ token: 'urn:uuid:b', expiresAt: 2000 }))
          yield* t.putLock(lock({ token: 'urn:uuid:c', expiresAt: 3000 }))
        })
        assert.equal(await run(() => t.removeExpiredLocks(2000)), 2)
        assert.deepEqual(
          (await run(() => t.locksRootedAt([id('d1')]))).map((l) => l.token),
          ['urn:uuid:c'],
        )
        await run(() => t.removeLock('urn:uuid:c'))
        await run(() => t.removeLock('urn:uuid:c'))
        assert.equal(await run(() => t.lockCount()), 0)
        assert.equal(await run(() => t.removeExpiredLocks(9999)), 0)
      }))
  })

  describe(`${h.name} files tables: change log`, () => {
    const rows = [
      change({ token: 1n, node: id('d1'), parent: ROOT, name: 'Docs', isDir: true }),
      change({ token: 2n, node: id('f1') }),
      change({ token: 2n, node: id('f2'), name: 'A.txt', op: 'remove' }),
      change({ token: 3n, node: id('d2'), parent: id('d1'), name: 'Pics', isDir: true }),
      change({ token: 4n, node: id('d1'), parent: null, name: 'Docs', op: 'acl', isDir: true }),
      change({ token: 5n, node: id('f3'), parent: id('d2'), name: 'deep.png' }),
    ]
    const log = (run: FilesTablesInstance['run']) =>
      run(function* () {
        for (const r of rows) yield* t.addChange(r)
      })
    const brief = (cs: readonly FileChangeRow[]) => cs.map((c) => `${c.token}${c.op[0]}${c.node}`)

    it('returns an account scope in token order within (since, until], at most the limit', () =>
      scenario([], async (run) => {
        await log(run)
        assert.deepEqual(brief(await run(() => t.changes({ account: true }, 0n, 99n, 100))), [
          '1pd1',
          '2pf1',
          '2rf2',
          '3pd2',
          '4ad1',
          '5pf3',
        ])
        assert.deepEqual(brief(await run(() => t.changes({ account: true }, 2n, 4n, 100))), ['3pd2', '4ad1'])
        assert.deepEqual(brief(await run(() => t.changes({ account: true }, 0n, 99n, 2))), ['1pd1', '2pf1'])
        assert.deepEqual(await run(() => t.changes({ account: true }, 5n, 99n, 10)), [])
        assert.deepEqual(await run(() => t.changes({ account: true }, 0n, 0n, 10)), [])
        assert.deepEqual((await run(() => t.changes({ account: true }, 0n, 1n, 10)))[0], rows[0])
      }))

    it('returns a directory scope: rows that entered or left it, and its own ACL rows', () =>
      scenario([], async (run) => {
        await log(run)
        assert.deepEqual(brief(await run(() => t.changes({ dir: id('d1') }, 0n, 99n, 100))), [
          '2pf1',
          '2rf2',
          '3pd2',
          '4ad1',
        ])
        assert.deepEqual(brief(await run(() => t.changes({ dir: ROOT }, 0n, 99n, 100))), ['1pd1'])
        assert.deepEqual(brief(await run(() => t.changes({ dir: id('d2') }, 0n, 99n, 100))), ['5pf3'])
        assert.deepEqual(await run(() => t.changes({ dir: id('nope') }, 0n, 99n, 100)), [])
      }))

    it('keeps rows of one token in the order they were added', () =>
      scenario([], async (run) => {
        await run(function* () {
          for (const n of ['a', 'b', 'c', 'd']) yield* t.addChange(change({ token: 7n, node: id(n) }))
        })
        assert.deepEqual(
          (await run(() => t.changes({ account: true }, 6n, 7n, 10))).map((c) => c.node),
          ['a', 'b', 'c', 'd'],
        )
      }))

    it('trims rows below a token and reports how many', () =>
      scenario([], async (run) => {
        await log(run)
        assert.equal(await run(() => t.trimChanges(3n)), 3)
        assert.deepEqual(brief(await run(() => t.changes({ account: true }, 0n, 99n, 100))), ['3pd2', '4ad1', '5pf3'])
        assert.equal(await run(() => t.trimChanges(3n)), 0)
        assert.equal(await run(() => t.trimChanges(99n)), 3)
        assert.deepEqual(await run(() => t.changes({ account: true }, 0n, 99n, 100)), [])
      }))
  })
}
