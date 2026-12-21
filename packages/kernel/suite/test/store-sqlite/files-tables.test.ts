import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { FileNodeId } from '#files'
import { runFilesSync } from '#store'
import { MIGRATIONS, SqliteFilesTables } from '#store-sqlite'
import { filesTablesTests, nodeRow } from '../../../../../conformance/files/tables-kit.ts'
import { filesSearchTests } from '../../../../../conformance/store/files-search-kit.ts'

const harness = {
  name: 'sqlite',
  async open() {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    for (const m of MIGRATIONS) db.exec(m)
    const tables = new SqliteFilesTables(db)
    return {
      run: async <T>(step: () => Parameters<typeof runFilesSync<T>>[0]) =>
        tables.atomic(() => runFilesSync(step(), tables)),
      destroy: async () => db.close(),
    }
  },
}

filesTablesTests(harness)
filesSearchTests(harness)

describe('SqliteFilesTables: connections and checks', () => {
  it('serves a new connection after reconnect', () => {
    const db = new DatabaseSync(':memory:')
    for (const m of MIGRATIONS) db.exec(m)
    const t = new SqliteFilesTables(db)
    t.putNode(nodeRow({ id: 'root', parent: null, name: '', nameKey: '', role: 'root' }))
    const next = new DatabaseSync(':memory:')
    for (const m of MIGRATIONS) next.exec(m)
    t.reconnect(next)
    assert.equal(t.node('root' as FileNodeId), undefined)
    assert.equal(t.account().nodes, 0)
    db.close()
  })

  it('stores an unseeded account row again', () => {
    const db = new DatabaseSync(':memory:')
    for (const m of MIGRATIONS) db.exec(m)
    const t = new SqliteFilesTables(db)
    t.setAccount({ token: 4n, trimmedBelow: 1n, seeded: true, storage: 1, nodes: 1 })
    t.setAccount({ token: 5n, trimmedBelow: 1n, seeded: false, storage: 0, nodes: 0 })
    assert.deepEqual(t.account(), { token: 5n, trimmedBelow: 1n, seeded: false, storage: 0, nodes: 0 })
    db.close()
  })

  it('refuses a file without a blob and a directory with a size', () => {
    const db = new DatabaseSync(':memory:')
    for (const m of MIGRATIONS) db.exec(m)
    const t = new SqliteFilesTables(db)
    assert.throws(() => t.putNode(nodeRow({ id: 'f', type: 'file', blob: null })), /CHECK/)
    assert.throws(() => t.putNode(nodeRow({ id: 'd', size: 1 })), /CHECK/)
    assert.throws(() => t.putNode(nodeRow({ id: 'r', parent: null })), /CHECK/)
    db.close()
  })
})
