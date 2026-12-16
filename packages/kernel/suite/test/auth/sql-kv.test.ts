import assert from 'node:assert/strict'
import { test } from 'node:test'
import { migrate, openSqliteDb, type SqlDb, SqlKeyValueStore } from '#auth'

// The SQLite adapter caches SELECT results by statement and parameters, and starts over past a few thousand: a read
// whose parameters change with the clock would fill it with entries nothing reads again.
test('a KV read sends the same statement and parameters at every clock reading', async () => {
  const inner = openSqliteDb(':memory:')
  await migrate(inner)
  const reads = new Set<string>()
  const db: SqlDb = {
    dialect: inner.dialect,
    all: (sql, params, signal) => {
      reads.add(JSON.stringify([sql, params]))
      return inner.all(sql, params, signal)
    },
    run: (sql, params, signal) => inner.run(sql, params, signal),
    transaction: (fn, signal) => inner.transaction(fn, signal),
    close: () => inner.close(),
  }
  let now = 1_000_000
  const kv = new SqlKeyValueStore(db, () => now)
  await kv.set('k', 'v', 10)
  for (let i = 0; i < 5; i++) {
    now += 1000
    assert.equal(await kv.get('k'), 'v')
  }
  assert.equal(reads.size, 1)
  now += 10_000
  assert.equal(await kv.get('k'), null)
  await kv.set('forever', 'v')
  assert.equal(await kv.get('forever'), 'v')
  await kv.set('kept', 'v', { ttl: 10, keep: true })
  assert.equal(await kv.incr('kept:n', 1, { keep: true }), 1)
  now += 10_000
  assert.equal(await kv.get('kept'), null)
  await db.close()
})
