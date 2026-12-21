import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import pg from 'pg'
import { createPostgresDriver, PostgresFilesTables } from '#store'
import { types } from '#store/sql'
import { dir, filesTablesTests } from '../../../../../conformance/store/files-tables-kit.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const server = lazyPostgres()
after(() => server.stop())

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
})

/** One account inside a transaction that is rolled back at the end: tests share the schema and leave nothing. */
async function account(name: string, client?: pg.PoolClient) {
  const tx = client ?? (await pool.connect())
  if (!client) await tx.query('BEGIN')
  const { rows } = await tx.query('INSERT INTO file_accounts (name) VALUES ($1) RETURNING fid', [name])
  return { tx, tables: new PostgresFilesTables(tx, rows[0].fid as bigint) }
}

filesTablesTests({
  name: 'postgres',
  async open() {
    const { tx, tables } = await account('a')
    return {
      tables,
      async rejects(fn) {
        await tx.query('SAVEPOINT attempt')
        await assert.rejects(fn)
        await tx.query('ROLLBACK TO attempt')
      },
      async close() {
        await tx.query('ROLLBACK')
        tx.release()
      },
    }
  },
})

describe('PostgresFilesTables: accounts', () => {
  it('keeps the rows of one account from another: same ids, separate trees, counters, ACLs, locks and logs', async () => {
    const a = await account('a')
    const b = await account('b', a.tx)
    try {
      await a.tables.putNode(dir('', null, { id: 'root' as never, role: 'root', nameKey: '' }))
      await b.tables.putNode(dir('', null, { id: 'root' as never, role: 'root', nameKey: '' }))
      await a.tables.putNode(dir('Docs', 'root'))
      await a.tables.putAcl('D-Docs' as never, 'u1', 'lr')
      await a.tables.setAccount({ token: 3n, trimmedBelow: 1n, seeded: true, storage: 9, nodes: 1 })
      await a.tables.addChange({
        token: 3n,
        node: 'D-Docs' as never,
        parent: 'root' as never,
        name: 'Docs',
        op: 'put',
        isDir: true,
        createdToken: 3n,
      })
      assert.equal(await b.tables.node('D-Docs' as never), undefined)
      assert.deepEqual(await b.tables.children('root' as never, '', 10), [])
      assert.deepEqual(await b.tables.aclFor(['u1']), [])
      assert.deepEqual(await b.tables.changes({ account: true }, 0n, 10n, 10), [])
      assert.deepEqual(await b.tables.blobs('', 10), [])
      assert.equal((await b.tables.account()).seeded, false)
      assert.equal((await a.tables.account()).storage, 9)
    } finally {
      await a.tx.query('ROLLBACK')
      a.tx.release()
    }
  })

  it('removes an account row with everything under it', async () => {
    const a = await account('gone')
    try {
      await a.tables.putNode(dir('', null, { id: 'root' as never, role: 'root', nameKey: '' }))
      await a.tables.putNode(dir('Docs', 'root'))
      await a.tables.putAcl('D-Docs' as never, 'u1', 'lr')
      await a.tables.putSubscription({ principal: 'u1', node: 'D-Docs' as never, subscribed: true })
      await a.tx.query('DELETE FROM file_accounts WHERE name = $1', ['gone'])
      for (const table of ['file_nodes', 'file_acl', 'file_subscriptions', 'file_locks', 'file_changes'])
        assert.deepEqual((await a.tx.query(`SELECT 1 FROM ${table}`)).rows, [], table)
    } finally {
      await a.tx.query('ROLLBACK')
      a.tx.release()
    }
  })
})
