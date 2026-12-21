import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { type FileNodeId, ROOT_ID } from '#files'
import type { AsyncFilesTables, FilesTables } from '#store'
import { MIGRATIONS, SqliteFilesTables } from '#store-sqlite'
import { dir, file, filesTablesTests } from '../../../../../conformance/store/files-tables-kit.ts'

const id = (s: string) => s as FileNodeId

function sqlite(): { db: DatabaseSync; t: SqliteFilesTables } {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  for (const m of MIGRATIONS) db.exec(m)
  return { db, t: new SqliteFilesTables(db) }
}

/** The kit speaks `AsyncFilesTables`; a synchronous driver answers each call at once. */
const asAsync = (t: FilesTables): AsyncFilesTables =>
  new Proxy({} as AsyncFilesTables, {
    get:
      (_target, key) =>
      async (...args: unknown[]) =>
        (t[key as keyof FilesTables] as (...a: unknown[]) => unknown).apply(t, args),
  })

filesTablesTests({
  name: 'sqlite',
  async open() {
    const { db, t } = sqlite()
    return {
      tables: asAsync(t),
      rejects: (fn) => assert.rejects(fn).then(() => undefined),
      close: async () => db.close(),
    }
  },
})

describe('SqliteFilesTables: atomic and reconnect', () => {
  const seeded = () => {
    const x = sqlite()
    x.t.putNode(dir('', null, { id: id(ROOT_ID), role: 'root', nameKey: '' }))
    return x
  }

  it('undoes the writes of a failed unit, also in a nested one, and keeps the rest', () => {
    const { t } = seeded()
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
    assert.ok(t.child(id(ROOT_ID), 'kept'))
    assert.equal(t.child(id(ROOT_ID), 'undone'), undefined)
    assert.throws(() =>
      t.atomic(() => {
        t.putNode(file('outer', ROOT_ID))
        throw new Error('outer')
      }),
    )
    assert.equal(t.child(id(ROOT_ID), 'outer'), undefined)
  })

  it('serves a new connection after reconnect', () => {
    const { db, t } = seeded()
    const next = new DatabaseSync(':memory:')
    for (const m of MIGRATIONS) next.exec(m)
    t.reconnect(next)
    assert.equal(t.account().nodes, 0)
    assert.equal(t.node(id('D-Docs')), undefined)
    assert.equal(t.node(id(ROOT_ID)), undefined)
    db.close()
  })
})
