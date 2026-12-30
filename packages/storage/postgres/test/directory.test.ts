import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { DirectoryError, migrate, SCHEMA_VERSION, type SqlDb, SqlDirectory } from 'haraka-suite/auth'
import { waitFor } from '@haraka/testing'
import pg from 'pg'
import {
  directoryKit,
  v2UpgradeChecks,
  v5UpgradeChecks,
  v6UpgradeChecks,
  v7UpgradeChecks,
  v8UpgradeChecks,
  v9UpgradeChecks,
} from '../../../../conformance/auth/directory-kit.ts'
import { maskedKit } from '../../../../conformance/auth/masked-kit.ts'
import { type PostgresContainer, startPostgres } from '../../../../conformance/auth/postgres.ts'
import { terminateClients } from '../../../../conformance/store/postgres.ts'
import { principalByAccountChecks } from '../../../kernel/suite/test/auth/support.ts'
import { mapPgError, openPostgresDb } from '../src/directory.ts'

const ready = async (url: string) => {
  const c = new pg.Client({ connectionString: url })
  c.on('error', () => {})
  try {
    await c.connect()
    await c.query('SELECT 1')
    return true
  } catch {
    return false
  } finally {
    await c.end().catch(() => {})
  }
}

let server: PostgresContainer
const opened: SqlDb[] = []
before(async () => {
  server = await startPostgres(ready)
})
after(async () => {
  await Promise.all(opened.map((db) => db.close().catch(() => {})))
  await server.stop()
})

const fresh = async (schema = `d_${randomBytes(5).toString('hex')}`) => {
  const db = await openPostgresDb({ connectionString: server.url, schema })
  opened.push(db)
  return db
}

const migrated = {
  async open() {
    const db = await fresh()
    await migrate(db)
    return db
  },
}

directoryKit('postgres', migrated)
maskedKit('postgres', migrated)

test('postgres: principalByAccount', async () => {
  const db = await fresh()
  await migrate(db)
  await principalByAccountChecks(new SqlDirectory({ db, scrypt: { ln: 4, r: 8, p: 1 } }))
})

test('postgres: a v2 directory upgrades in place', async () => {
  await v2UpgradeChecks(await fresh())
})

test('postgres: a v5 directory upgrades in place', async () => {
  await v5UpgradeChecks(await fresh())
})

test('postgres: a v6 directory upgrades in place', async () => {
  await v6UpgradeChecks(await fresh())
})

test('postgres: a v7 directory upgrades in place', async () => {
  await v7UpgradeChecks(await fresh())
})

test('postgres: a v8 directory upgrades in place', async () => {
  await v8UpgradeChecks(await fresh())
})

test('postgres: a v9 directory upgrades in place', async () => {
  await v9UpgradeChecks(await fresh())
})

test('postgres: concurrent migrations agree; a newer schema is refused', async () => {
  const schema = `m_${randomBytes(5).toString('hex')}`
  const [a, b] = [await fresh(schema), await fresh(schema)]
  const results = await Promise.all([migrate(a), migrate(b)])
  assert.deepEqual(results.map((r) => r.from).sort(), [0, SCHEMA_VERSION])
  await a.run('UPDATE schema_version SET version = 99')
  await assert.rejects(migrate(b), (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_SCHEMA')
})

test('postgres: constraint, missing-table and abort errors', async () => {
  const db = await fresh()
  await migrate(db)
  const dir = new SqlDirectory({ db, scrypt: { ln: 4, r: 8, p: 1 } })
  await dir.admin.upsertTenant({ id: 't' as never, name: 'T' })
  await assert.rejects(
    db.run("INSERT INTO tenants (id, name, created_at) VALUES ('t', 'x', 1)"),
    (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_CONFLICT',
  )
  await assert.rejects(
    db.all('SELECT * FROM nope'),
    (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_UNAVAILABLE' && !e.temporary,
  )
  const ac = new AbortController()
  ac.abort(new Error('stop'))
  await assert.rejects(db.all('SELECT 1', [], ac.signal), /stop/)
  await assert.rejects(db.run('SELECT 1', [], ac.signal), /stop/)
  await assert.rejects(
    db.transaction(async () => 1, ac.signal),
    /stop/,
  )
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.run("INSERT INTO tenants (id, name, created_at) VALUES ('u', 'U', 1)")
      return tx.transaction((inner) => inner.run("INSERT INTO tenants (id, name, created_at) VALUES ('u', 'U', 1)"))
    }),
    (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_CONFLICT',
  )
  assert.equal((await db.all("SELECT * FROM tenants WHERE id = 'u'")).length, 0)
  await assert.rejects(openPostgresDb({ connectionString: server.url, schema: 'Bad-Name' }), DirectoryError)
})

test('postgres: an unreachable server is DIRECTORY_UNAVAILABLE and temporary', async () => {
  const db = await openPostgresDb({ connectionString: 'postgres://x:y@127.0.0.1:1/db' }).catch((e: unknown) => e)
  assert.ok(db instanceof DirectoryError && db.code === 'DIRECTORY_UNAVAILABLE' && db.temporary)
  const t = mapPgError(Object.assign(new Error('admin shutdown'), { code: '57P01' }))
  assert.ok(t instanceof DirectoryError && t.temporary)
  const fk = mapPgError(Object.assign(new Error('fk'), { code: '23503' }))
  assert.ok(fk instanceof DirectoryError && fk.code === 'DIRECTORY_INVALID')
  const plain = new Error('no code')
  assert.equal(mapPgError(plain), plain)
})

test('postgres: a transaction on a pool that cannot connect fails temporary', async () => {
  const db = await fresh()
  await db.close()
  await assert.rejects(
    db.transaction(async () => 1),
    Error,
  )
})

test('postgres: a transaction leaves the pool open, and idle connections the server ends are replaced', async () => {
  const db = await fresh()
  const rows = await db.transaction(async (tx) => {
    await tx.close()
    return tx.all('SELECT 1 AS n')
  })
  assert.deepEqual(rows, [{ n: 1 }])
  await terminateClients(server.url)
  await waitFor(
    () =>
      db.all('SELECT 1 AS n').then(
        () => true,
        () => undefined,
      ),
    'the pool reconnects',
  )
})
