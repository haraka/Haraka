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

  it('resets an account: no row of any table stays and every token it handed out expires', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    for (const m of MIGRATIONS) db.exec(m)
    const t = new SqliteFilesTables(db)
    t.putNode(nodeRow({ id: 'root', parent: null, name: '', nameKey: '', role: 'root' }))
    t.putNode(nodeRow({ id: 'd' }))
    t.putAcl('d' as FileNodeId, 'u1', 'lr')
    t.putSubscription({ principal: 'u1', node: 'd' as FileNodeId, subscribed: true })
    t.putLock({
      token: 'urn:uuid:1',
      node: 'd' as FileNodeId,
      principal: 'p' as never,
      owner: null,
      infinite: false,
      expiresAt: 9,
      created: 1,
    })
    t.addChange({
      token: 7n,
      node: 'd' as FileNodeId,
      parent: null,
      name: 'd',
      op: 'put',
      isDir: true,
      createdToken: 7n,
    })
    t.setAccount({ token: 7n, trimmedBelow: 1n, seeded: true, storage: 5, nodes: 1 })
    t.reset()
    for (const table of ['file_node', 'file_acl', 'file_subscription', 'file_lock', 'file_change'])
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0, table)
    assert.deepEqual(t.account(), { token: 8n, trimmedBelow: 9n, seeded: false, storage: 0, nodes: 0 })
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
