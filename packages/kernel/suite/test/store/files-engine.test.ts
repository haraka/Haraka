import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BlobId, PrincipalId } from 'haraka/core'
import { type FileNodeId, type FilesError, MAX_CHILDREN, MAX_SUBTREE_NODES, QUERY_MAX_ROWS, type FileOp } from '#files'
import {
  type EngineApplyOptions,
  FilesEngine,
  type FilesStep,
  type FilesWriteLimits,
  type FileNodeRow,
  MemoryFilesTables,
  runFilesAsync,
  runFilesSync,
  filesError,
  filesTables,
  StoreError,
} from '#store'
import { nodeRow } from '../../../../../conformance/files/tables-kit.ts'

/** The engine over rows written straight into the tables: states a client could never reach, and sizes it would not wait for. */
const NOW = 1_000_000
const LIMITS: FilesWriteLimits = { maxFileSize: 2 ** 40, maxNodes: null, storage: null }
const OPTS: EngineApplyOptions = {
  onExists: 'fail',
  atomic: false,
  origin: { protocol: 'system', principal: null, session: null },
}
const id = (s: string) => s as FileNodeId
const code = (c: string) => (err: unknown) => (err as FilesError)?.code === c
const blob = 'a'.repeat(64) as BlobId

function open() {
  const tables = new MemoryFilesTables()
  const engine = new FilesEngine({ now: () => NOW })
  const run = <T>(step: () => FilesStep<T>) => tables.atomic(() => runFilesSync(step(), tables))
  run(() => engine.seed())
  const trash = run(() => engine.trashRow())
  const put = (over: Parameters<typeof nodeRow>[0]) => tables.putNode(nodeRow(over))
  const file = (over: Parameters<typeof nodeRow>[0]) =>
    put({ type: 'file', blob, size: 1, mediaType: 'text/plain', ...over })
  const apply = (ops: readonly FileOp[], o: Partial<EngineApplyOptions> = {}) =>
    run(() => engine.apply(ops, { ...OPTS, ...o }, LIMITS, new Map()))
  return { tables, engine, run, trash, put, file, apply }
}

/** `count` files under `parent`, named `<prefix><n>`. */
function fill(w: ReturnType<typeof open>, parent: string, count: number, prefix = 'f') {
  for (let i = 0; i < count; i++)
    w.file({ id: `${prefix}${i}`, name: `${prefix}${i}`, nameKey: `${prefix}${i}`, parent: id(parent) })
}

const failedWith = (r: { results: readonly { ok: boolean; error?: FilesError }[] }, i = 0) => r.results[i]?.error?.code

describe('files engine on rows it cannot reach itself', () => {
  it('reports an account without a Trash directory', () => {
    const tables = new MemoryFilesTables()
    const engine = new FilesEngine()
    assert.throws(() => runFilesSync(engine.trashRoot(), tables), code('FILES_CORRUPT'))
  })

  it('refuses a query that would examine too many rows and pages through the rows it may', () => {
    const w = open()
    fill(w, 'root', 600, 'a')
    const q = { filter: null, sort: [], depth: null } as const
    assert.equal(w.run(() => w.engine.query(q, { position: 0, limit: null })).total, 601)
    for (let i = 0; i < QUERY_MAX_ROWS; i++)
      w.file({ id: `g${i}`, name: `g${i}`, nameKey: `g${i}`, parent: id('root') })
    assert.throws(() => w.run(() => w.engine.query(q, { position: 0, limit: null })), code('FILES_TOO_MANY'))
  })

  it('gives up looking for a free name after many tries', () => {
    const w = open()
    w.file({ id: 'x', name: 'x', nameKey: 'x' })
    for (let n = 2; n < 10_000; n++) w.file({ id: `x${n}`, name: `x (${n})`, nameKey: `x (${n})` })
    const r = w.apply([{ op: 'copy', id: id('x'), parent: id('root'), name: 'x', recursive: false }], {
      onExists: 'rename',
    })
    assert.equal(failedWith(r), 'FILES_TOO_MANY')
  })

  it('refuses to destroy, copy or lock more nodes than one commit takes', () => {
    const w = open()
    w.put({ id: 'big', name: 'big' })
    fill(w, 'big', MAX_SUBTREE_NODES, 'f')
    const r = w.apply([{ op: 'destroy', id: id('big'), recursive: true }])
    assert.equal(failedWith(r), 'FILES_TOO_MANY')
    const c = w.apply([{ op: 'copy', id: id('big'), parent: id('root'), name: 'again', recursive: true }])
    assert.equal(failedWith(c), 'FILES_TOO_MANY')
    const l = () =>
      w.run(() =>
        w.engine.lock(
          { id: id('big') },
          { principal: 'p' as PrincipalId, infinite: true, timeoutSeconds: null },
          { id: blob, size: 0 },
          OPTS,
          LIMITS,
        ),
      )
    assert.throws(l, code('FILES_TOO_MANY'))
  })

  it('refuses to destroy a tree that holds a role directory', () => {
    const w = open()
    w.put({ id: 'bin', name: 'bin' })
    w.tables.putNode({ ...w.trash, parent: id('bin'), modseq: 1n } as FileNodeRow)
    const r = w.apply([{ op: 'destroy', id: id('bin'), recursive: true }])
    assert.equal(failedWith(r), 'FILES_ROLE')
  })

  it('refuses a directory with too many members: create, copy and move into it', () => {
    const w = open()
    w.put({ id: 'full', name: 'full' })
    fill(w, 'full', MAX_CHILDREN, 'f')
    w.put({ id: 'src', name: 'src' })
    w.file({ id: 'one', name: 'one', nameKey: 'one', parent: id('src') })
    const r = w.apply([
      { op: 'mkdir', parent: id('full'), name: 'new' },
      { op: 'copy', id: id('one'), parent: id('full'), name: 'c', recursive: false },
      { op: 'update', id: id('one'), patch: { parent: id('full') } },
    ])
    assert.deepEqual(
      [0, 1, 2].map((i) => failedWith(r, i)),
      ['FILES_TOO_MANY', 'FILES_TOO_MANY', 'FILES_TOO_MANY'],
    )
  })

  it('refuses to move a directory with too many nodes under it to a deeper place', () => {
    const w = open()
    w.put({ id: 'big', name: 'big' })
    w.put({ id: 'p', name: 'p', parent: id('big') })
    w.put({ id: 'q', name: 'q', parent: id('big') })
    fill(w, 'p', 50_001, 'a')
    fill(w, 'q', 50_001, 'b')
    w.put({ id: 'deep', name: 'deep' })
    w.put({ id: 'deeper', name: 'deeper', parent: id('deep') })
    const r = w.apply([{ op: 'update', id: id('big'), patch: { parent: id('deeper') } }])
    assert.equal(failedWith(r), 'FILES_TOO_MANY')
  })

  it('lists every ACL entry across pages of directories', () => {
    const w = open()
    for (let i = 0; i < 520; i++) {
      w.put({ id: `d${i}`, name: `d${i}`, nameKey: `d${i}` })
      w.tables.putAcl(id(`d${i}`), 'p', 'lr')
    }
    assert.equal(w.run(() => w.engine.aclAll()).length, 520)
  })

  describe('verify', () => {
    const problems = (w: ReturnType<typeof open>) => w.run(() => w.engine.verify())

    it('is clean after seeding, also across pages of rows', () => {
      assert.deepEqual(problems(open()), [])
      const w = open()
      for (let i = 0; i < 520; i++) w.put({ id: `d${i}`, name: `d${i}`, nameKey: `d${i}` })
      w.tables.setAccount({ ...w.tables.account(), nodes: 520 })
      assert.deepEqual(problems(w), [])
    })

    it('names each broken invariant', () => {
      const w = open()
      w.put({ id: 'a', name: 'A', nameKey: 'wrong' })
      w.put({ id: 'orphan', name: 'orphan', parent: id('missing') })
      w.file({ id: 'f', name: 'f', nameKey: 'f' })
      w.put({ id: 'under', name: 'under', parent: id('f') })
      w.put({ id: 'dirsize', name: 'dirsize', size: 5 })
      w.tables.putNode(nodeRow({ id: 'blobless', type: 'file', blob: null, size: 0 }))
      w.put({ id: 'future', name: 'future', modseq: 99n })
      w.put({ id: 'hid', name: 'hid', state: 1 })
      w.put({ id: 'live', name: 'live', parent: id('hid') })
      let deep = 'root'
      for (let i = 0; i < 33; i++) {
        w.put({ id: `l${i}`, name: `l${i}`, parent: id(deep) })
        deep = `l${i}`
      }
      w.tables.addChange({
        token: 5n,
        node: id('a'),
        parent: null,
        name: 'a',
        op: 'put',
        isDir: true,
        createdToken: 5n,
      })
      w.tables.addChange({
        token: 3n,
        node: id('a'),
        parent: null,
        name: 'a',
        op: 'put',
        isDir: true,
        createdToken: 3n,
      })
      const found = problems(w)
        .map((p) => p.split(':')[0])
        .toSorted()
      for (const kind of [
        'name-key',
        'orphan',
        'parent-type',
        'directory-size',
        'blob-column',
        'node-token',
        'hidden-parent',
        'depth',
        'storage',
        'nodes',
        'changelog-order',
        'changelog-above-account',
      ])
        assert.ok(found.includes(kind), kind)
    })

    it('finds a missing root and a doubled role', () => {
      const tables = new MemoryFilesTables()
      const engine = new FilesEngine()
      tables.putNode(nodeRow({ id: 'x', parent: null, name: 'x', role: 'root' }))
      tables.putNode(nodeRow({ id: 'y', parent: null, name: 'y' }))
      const found = runFilesSync(engine.verify(), tables).map((p) => p.split(':')[0])
      assert.ok(found.includes('root'))
      assert.ok(found.includes('roles'))
    })
  })
})

describe('queries by parent', () => {
  it('list one big directory by its parent index, with paging, but still refuse an unbounded scan', () => {
    const w = open()
    w.put({ id: 'big', name: 'big' })
    fill(w, 'big', QUERY_MAX_ROWS + 5000, 'f')
    const window = { position: 12_000, limit: 10 }
    const byParent = w.run(() =>
      w.engine.query(
        { filter: { parentId: id('big') }, sort: [{ property: 'name', ascending: true }], depth: null },
        window,
      ),
    )
    assert.equal(byParent.total, QUERY_MAX_ROWS + 5000)
    assert.equal(byParent.ids.length, 10)
    const nested = w.run(() =>
      w.engine.query(
        {
          filter: { operator: 'AND', conditions: [{ nodeType: 'file' }, { parentId: id('big') }] },
          sort: [],
          depth: null,
        },
        { position: 0, limit: 1 },
      ),
    )
    assert.equal(nested.total, QUERY_MAX_ROWS + 5000)
    const scoped = w.run(() =>
      w.engine.query(
        { filter: { parentId: id('big') }, sort: [], depth: null, scope: [id('f0')] },
        { position: 0, limit: null },
      ),
    )
    assert.deepEqual(scoped.ids, [id('f0')])
    const unknown = w.run(() =>
      w.engine.query({ filter: { parentId: id('nope') }, sort: [], depth: null }, { position: 0, limit: null }),
    )
    assert.equal(unknown.total, 0)
    const top = w.run(() =>
      w.engine.query({ filter: { isTopLevel: true }, sort: [], depth: null }, { position: 0, limit: null }),
    )
    assert.equal(top.total, 2)
    assert.throws(
      () =>
        w.run(() =>
          w.engine.query({ filter: { nodeType: 'file' }, sort: [], depth: null }, { position: 0, limit: null }),
        ),
      code('FILES_TOO_MANY'),
    )
  })
})

describe('queries that are not by parent', () => {
  it('scan for an OR, a NOT and an AND without a parent', () => {
    const w = open()
    w.file({ id: 'a', name: 'a', nameKey: 'a' })
    const ids = (filter: Parameters<FilesEngine['query']>[0]['filter']) =>
      w.run(() => w.engine.query({ filter, sort: [], depth: null }, { position: 0, limit: null })).total
    assert.equal(ids({ operator: 'OR', conditions: [{ parentId: id('root') }] }), 2)
    assert.equal(ids({ operator: 'OR', conditions: [{ parentId: id('nope') }] }), 0)
    assert.equal(ids({ operator: 'NOT', conditions: [{ parentId: id('root') }] }), 0)
    assert.equal(ids({ operator: 'AND', conditions: [{ nodeType: 'file' }, { isTopLevel: false }] }), 0)
  })
})

describe('cycles', () => {
  it('stops a walk up a cycle, refuses a move through one, and verify names it', () => {
    const w = open()
    w.put({ id: 'a', name: 'a' })
    w.put({ id: 'b', name: 'b', parent: id('a') })
    w.put({ id: 'c', name: 'c' })
    w.tables.putNode(nodeRow({ id: 'a', name: 'a', parent: id('b') }))
    const r = w.apply([{ op: 'update', id: id('c'), patch: { parent: id('a') } }])
    assert.equal(failedWith(r), 'FILES_CORRUPT')
    assert.ok(w.run(() => w.engine.verify()).some((p) => p.startsWith('cycle:')))
  })
})

describe('the async runner', () => {
  it('runs a step against asynchronous tables and passes a table error into the step', async () => {
    const tables = new MemoryFilesTables()
    const later = new Proxy(tables, {
      get:
        (target, key) =>
        (...args: unknown[]) =>
          Promise.resolve().then(() => {
            if (key === 'lockCount') throw new Error('table down')
            return (target[key as keyof MemoryFilesTables] as (...a: unknown[]) => unknown)(...args)
          }),
    })
    const engine = new FilesEngine({ now: () => NOW })
    // @ts-expect-error the proxy answers every method with a promise, which is what AsyncFilesTables is
    await runFilesAsync(engine.seed(), later)
    // @ts-expect-error as above
    const root = await runFilesAsync(engine.root(), later)
    assert.equal(root.id, 'root')
    // @ts-expect-error as above
    await assert.rejects(runFilesAsync(engine.resolve(id('nope'), []), later), code('FILES_NO_NODE'))
    const caught = function* (): FilesStep<string> {
      try {
        yield* filesTables.lockCount()
      } catch (err) {
        return (err as Error).message
      }
      return 'none'
    }
    // @ts-expect-error as above
    assert.equal(await runFilesAsync(caught(), later), 'table down')
  })
})

describe('storage failures', () => {
  it('map to the files errors, and other errors pass', () => {
    const corrupt = filesError(new StoreError('STORE_CORRUPT', 'bad page')) as FilesError
    assert.equal(corrupt.code, 'FILES_CORRUPT')
    const away = filesError(new StoreError('STORE_UNAVAILABLE', 'away', { temporary: true })) as FilesError
    assert.equal(away.code, 'FILES_UNAVAILABLE')
    assert.equal(away.temporary, true)
    const other = new Error('x')
    assert.equal(filesError(other), other)
  })
})
