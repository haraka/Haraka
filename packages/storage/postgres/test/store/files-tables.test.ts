import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import type { FileNodeId } from 'haraka-suite/files'
import { type FilesStep, runFilesAsync } from 'haraka-suite/store'
import pg from 'pg'
import { createPostgresDriver, PostgresFilesTables } from '#store'
import { transaction, types } from '#store/sql'
import { filesTablesTests, nodeRow } from '../../../../../conformance/files/tables-kit.ts'
import { filesSearchTests } from '../../../../../conformance/store/files-search-kit.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const server = lazyPostgres()

const schema = freshSchema()
let pool: pg.Pool
let url: string

before(async () => {
  url = await server.url()
  const driver = createPostgresDriver({ connectionString: url, schema })
  await driver.migrate()
  await driver.close()
  pool = new pg.Pool({ connectionString: url, types, options: `-c search_path=${schema}` })
})

after(async () => {
  await pool.end()
  await dropSchema(url, schema)
  await server.stop()
})

/** A new account row; a step runs in one transaction over it, as the driver's runner does. */
async function account() {
  const { rows } = await pool.query('INSERT INTO file_accounts (name) VALUES ($1) RETURNING fid', [
    `a-${randomBytes(6).toString('hex')}`,
  ])
  const fid = rows[0].fid as bigint
  return {
    fid,
    run: <T>(step: () => FilesStep<T>) =>
      transaction(pool, { retries: 0 }, (tx) => runFilesAsync(step(), new PostgresFilesTables(tx, fid))),
    destroy: async () => {
      await pool.query('DELETE FROM file_accounts WHERE fid = $1', [fid])
    },
  }
}

const harness = { name: 'postgres', open: account }
filesTablesTests(harness)
filesSearchTests(harness)

describe('PostgresFilesTables: accounts', () => {
  it('keeps one account from another: same ids, separate trees, counters, ACLs and logs', async () => {
    const [a, b] = [await account(), await account()]
    try {
      const { filesTables: t } = await import('haraka-suite/store')
      const root = nodeRow({ id: 'root', parent: null, name: '', nameKey: '', role: 'root' })
      for (const x of [a, b]) await x.run(() => t.putNode(root))
      await a.run(function* () {
        yield* t.putNode(nodeRow({ id: 'docs', name: 'Docs' }))
        yield* t.putAcl('docs' as FileNodeId, 'u1', 'lr')
        yield* t.setAccount({ token: 3n, trimmedBelow: 1n, seeded: true, storage: 9, nodes: 1 })
        yield* t.addChange({
          token: 3n,
          node: 'docs' as FileNodeId,
          parent: root.id,
          name: 'Docs',
          op: 'put',
          isDir: true,
          createdToken: 3n,
        })
      })
      assert.equal(await b.run(() => t.node('docs' as FileNodeId)), undefined)
      assert.deepEqual(await b.run(() => t.children(root.id, '', 10)), [])
      assert.deepEqual(await b.run(() => t.aclFor(['u1'])), [])
      assert.deepEqual(await b.run(() => t.changes({ account: true }, 0n, 10n, 10)), [])
      assert.deepEqual(await b.run(() => t.blobs('', 10)), [])
      assert.equal((await b.run(() => t.account())).seeded, false)
      assert.equal((await a.run(() => t.account())).storage, 9)
    } finally {
      await a.destroy()
      await b.destroy()
    }
  })

  it('removes an account row with everything under it', async () => {
    const a = await account()
    const { filesTables: t } = await import('haraka-suite/store')
    await a.run(function* () {
      yield* t.putNode(nodeRow({ id: 'root', parent: null, name: '', nameKey: '', role: 'root' }))
      yield* t.putNode(nodeRow({ id: 'docs', name: 'Docs' }))
      yield* t.putAcl('docs' as FileNodeId, 'u1', 'lr')
      yield* t.putSubscription({ principal: 'u1', node: 'docs' as FileNodeId, subscribed: true })
      yield* t.putLock({
        token: 'urn:uuid:1',
        node: 'docs' as FileNodeId,
        principal: 'p1' as never,
        owner: null,
        infinite: false,
        expiresAt: 9,
        created: 1,
      })
      yield* t.addChange({
        token: 1n,
        node: 'docs' as FileNodeId,
        parent: null,
        name: 'Docs',
        op: 'acl',
        isDir: true,
        createdToken: 1n,
      })
    })
    await a.destroy()
    for (const table of ['file_nodes', 'file_acl', 'file_subscriptions', 'file_locks', 'file_changes'])
      assert.deepEqual((await pool.query(`SELECT 1 FROM ${table} WHERE fid = $1`, [a.fid])).rows, [], table)
  })
})
