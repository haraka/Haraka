import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { DirectoryError, migrate, openSqliteDb, SCHEMA_V1, SCHEMA_VERSION } from '#auth'
import {
  directoryKit,
  v2UpgradeChecks,
  v5UpgradeChecks,
  v6UpgradeChecks,
  v7UpgradeChecks,
  v8UpgradeChecks,
  v9UpgradeChecks,
} from '../../../../../conformance/auth/directory-kit.ts'
import { maskedKit } from '../../../../../conformance/auth/masked-kit.ts'
import { fixture, principalByAccountChecks } from './support.ts'

const memory = {
  async open() {
    const db = openSqliteDb(':memory:')
    await migrate(db)
    return db
  },
}

directoryKit('sqlite', memory)
maskedKit('sqlite', memory)

test('sqlite: migrate is idempotent, refuses a newer schema, survives reopen', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dir-'))
  const file = path.join(dir, 'directory.sqlite')
  try {
    const db = openSqliteDb(file)
    assert.deepEqual(await migrate(db), { from: 0, to: SCHEMA_VERSION })
    assert.deepEqual(await migrate(db), { from: SCHEMA_VERSION, to: SCHEMA_VERSION })
    await db.run('UPDATE schema_version SET version = 99')
    await assert.rejects(migrate(db), (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_SCHEMA')
    await db.close()
    await db.close()
    const again = openSqliteDb(file)
    assert.equal((await again.all('SELECT version FROM schema_version'))[0]?.version, 99)
    await again.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: transactions roll back on error and serialise with plain statements', async () => {
  const db = openSqliteDb(':memory:')
  await migrate(db)
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.run("INSERT INTO tenants (id, name, created_at) VALUES ('t', 'T', 1)")
      assert.equal((await tx.all('SELECT * FROM tenants')).length, 1)
      await tx.transaction(async (inner) =>
        inner.run("INSERT INTO tenants (id, name, created_at) VALUES ('t', 'dup', 1)"),
      )
    }),
    (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_CONFLICT',
  )
  assert.equal((await db.all('SELECT * FROM tenants')).length, 0)
  await assert.rejects(
    db.run('SELECT * FROM missing_table'),
    (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_UNAVAILABLE' && !e.temporary,
  )
  await assert.rejects(db.all('SELECT * FROM missing_table'), DirectoryError)
  const ac = new AbortController()
  ac.abort(new Error('aborted'))
  await assert.rejects(
    db.transaction(async () => 1, ac.signal),
    /aborted/,
  )
  await db.close()
})

test('sqlite: a locked database is DIRECTORY_UNAVAILABLE and temporary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dir-'))
  const file = path.join(dir, 'd.sqlite')
  try {
    const a = openSqliteDb(file)
    await migrate(a)
    const { DatabaseSync } = await import('node:sqlite')
    const holder = new DatabaseSync(file)
    holder.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE')
    const b = openSqliteDb(file)
    await b.run('PRAGMA busy_timeout = 1')
    await assert.rejects(
      b.run("INSERT INTO tenants (id, name, created_at) VALUES ('x', 'x', 1)"),
      (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_UNAVAILABLE' && e.temporary,
    )
    holder.exec('ROLLBACK')
    holder.close()
    await a.close()
    await b.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("sqlite: reads see every write, this connection's and another process's", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dir-'))
  const file = path.join(dir, 'd.sqlite')
  const names = async (db: ReturnType<typeof openSqliteDb>) =>
    (await db.all('SELECT name FROM tenants ORDER BY id')).map((r) => r.name)
  try {
    const a = openSqliteDb(file)
    await migrate(a)
    const b = openSqliteDb(file)
    assert.deepEqual(await names(a), [])
    await b.run("INSERT INTO tenants (id, name, created_at) VALUES ('1', 'other', 1)")
    // another connection's commit is seen from the next loop turn
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(await names(a), ['other'])
    await a.run("INSERT INTO tenants (id, name, created_at) VALUES ('2', 'own', 1)")
    assert.deepEqual(await names(a), ['other', 'own'])
    await a.transaction((tx) => tx.run("UPDATE tenants SET name = 'renamed' WHERE id = '2'"))
    assert.deepEqual(await names(a), ['other', 'renamed'])
    assert.deepEqual(
      (await a.all("INSERT INTO tenants (id, name, created_at) VALUES ('3', 'returned', 1) RETURNING name")).map(
        (r) => r.name,
      ),
      ['returned'],
    )
    assert.deepEqual(await names(a), ['other', 'renamed', 'returned'])
    for (let i = 0; i < 2001; i++) await a.all('SELECT name FROM tenants WHERE id = $1', [String(i)])
    assert.deepEqual(await names(a), ['other', 'renamed', 'returned'])
    await a.close()
    await b.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: a v1 directory upgrades in place', async () => {
  const db = openSqliteDb(':memory:')
  await db.run('CREATE TABLE schema_version (version INTEGER NOT NULL)')
  for (const s of SCHEMA_V1) await db.run(s)
  await db.run('INSERT INTO schema_version (version) VALUES (1)')
  await db.run("INSERT INTO tenants (id, name, created_at) VALUES ('kept', 'Kept', 1)")
  assert.deepEqual(await migrate(db), { from: 1, to: SCHEMA_VERSION })
  assert.equal((await db.all('SELECT name FROM tenants'))[0]?.name, 'Kept')
  assert.deepEqual(await db.all('SELECT * FROM webauthn_credentials'), [])
  assert.deepEqual(await db.all('SELECT * FROM masked_emails'), [])
  await db.close()
})

test('sqlite: a v2 directory upgrades in place', async () => {
  const db = openSqliteDb(':memory:')
  try {
    await v2UpgradeChecks(db)
  } finally {
    await db.close()
  }
})

test('sqlite: a v5 directory upgrades in place', async () => {
  const db = openSqliteDb(':memory:')
  try {
    await v5UpgradeChecks(db)
  } finally {
    await db.close()
  }
})

test('sqlite: a v6 directory upgrades in place', async () => {
  const db = openSqliteDb(':memory:')
  try {
    await v6UpgradeChecks(db)
  } finally {
    await db.close()
  }
})

test('sqlite: a v7 directory upgrades in place', async () => {
  const db = openSqliteDb(':memory:')
  try {
    await v7UpgradeChecks(db)
  } finally {
    await db.close()
  }
})

test('sqlite: a v8 directory upgrades in place', async () => {
  const db = openSqliteDb(':memory:')
  try {
    await v8UpgradeChecks(db)
  } finally {
    await db.close()
  }
})

test('sqlite: a v9 directory upgrades in place', async () => {
  const db = openSqliteDb(':memory:')
  try {
    await v9UpgradeChecks(db)
  } finally {
    await db.close()
  }
})

test('sqlite: principalByAccount', async () => {
  const f = await fixture()
  try {
    await principalByAccountChecks(f.dir)
  } finally {
    await f.close()
  }
})

test('sqlite: reads and writes wait for an active transaction to finish', async () => {
  const db = openSqliteDb(':memory:')
  await migrate(db)
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const tx = db.transaction(async (t) => {
    await t.run("INSERT INTO tenants (id, name, created_at) VALUES ('t1', 'First', 1)")
    await gate
    await t.run("UPDATE tenants SET name = 'Committed' WHERE id = 't1'")
  })
  // These run while the transaction is in flight and must wait for COMMIT.
  const readAfter = db.all('SELECT name FROM tenants WHERE id = $1', ['t1'])
  const writeAfter = db.run("INSERT INTO tenants (id, name, created_at) VALUES ('t2', 'Second', 2)")
  release()
  await tx
  assert.equal((await readAfter)[0]?.name, 'Committed')
  assert.equal(await writeAfter, 1)
  assert.equal((await db.all('SELECT id FROM tenants ORDER BY id')).length, 2)
  await db.close()
})
