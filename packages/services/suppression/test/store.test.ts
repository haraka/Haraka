import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import type { TenantId } from '@haraka/core'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../conformance/store/postgres.ts'
import { parseTarget, postgresDb, sqliteDb, SuppressionStore } from '../src/store.ts'

const A = 'tenant-a' as TenantId
const B = 'tenant-b' as TenantId
const DAY = 86_400_000

describe('parseTarget', () => {
  it('lower-cases addresses and domains and strips angle brackets', () => {
    assert.equal(parseTarget(' <Bob@Example.COM> '), 'bob@example.com')
    assert.equal(parseTarget('Example.com'), 'example.com')
  })
  it('refuses what is neither', () => {
    for (const bad of ['', 'nodot', '@example.com', 'a@', 'a@.x.com', 'a@x..com', 'a b@x.com', 'a@x.com,b@y.com', 'x.'])
      assert.equal(parseTarget(bad), null, bad)
    assert.equal(parseTarget(`${'a'.repeat(320)}@x.com`), null)
  })
})

/** The same behaviour on both drivers. */
function behaves(name: string, open: () => Promise<{ store: SuppressionStore; done(): Promise<void> }>) {
  describe(name, () => {
    it('checks an address by its own entry, else its domain, per tenant, ignoring case and expiry', async () => {
      const { store, done } = await open()
      try {
        await store.add({ tenant: A, target: 'bob@x.com', reason: 'complaint', source: 'fbl' }, 1000)
        await store.add({ tenant: A, target: 'y.com', reason: 'manual', source: 'admin' }, 1000)
        await store.add({ tenant: null, target: 'carol@x.com', reason: 'bounce', source: 'bounce' }, 1000)
        await store.add({ tenant: A, target: 'old@x.com', reason: 'bounce', source: 'bounce', expires: 2000 }, 1000)
        const got = await store.check(A, ['BOB@x.com', 'any@Y.com', 'carol@x.com', 'old@x.com', 'z@z.com'], 3000)
        assert.deepEqual(
          got.map((e) => e?.reason ?? null),
          ['complaint', 'manual', null, null, null],
        )
        assert.deepEqual(got[0], {
          tenant: A,
          target: 'bob@x.com',
          reason: 'complaint',
          source: 'fbl',
          created: 1000,
          expires: null,
        })
        assert.equal((await store.check(A, ['old@x.com'], 1500))[0]?.reason, 'bounce')
        // tenant isolation: B and the install's own list see none of A's entries
        assert.deepEqual(await store.check(B, ['bob@x.com', 'a@y.com'], 3000), [null, null])
        assert.equal((await store.check(null, ['carol@x.com'], 3000))[0]?.tenant, null)
        const many = Array.from({ length: 450 }, (_, i) => `u${i}@many.com`)
        await store.add({ tenant: A, target: 'u449@many.com', reason: 'manual', source: 'admin' }, 1000)
        assert.equal((await store.check(A, many, 3000)).filter(Boolean).length, 1)
      } finally {
        await done()
      }
    })

    it('replaces an entry, removes it, and pages the list', async () => {
      const { store, done } = await open()
      try {
        await store.add({ tenant: A, target: 'a@x.com', reason: 'bounce', source: 'bounce', expires: 9e12 }, 1)
        const replaced = await store.add({ tenant: A, target: 'a@x.com', reason: 'manual', source: 'admin' }, 2)
        assert.deepEqual([replaced.reason, replaced.created, replaced.expires], ['manual', 2, null])
        for (const t of ['b@x.com', 'c_1@x.com', 'd%@x.com', 'gone@x.com'])
          await store.add(
            { tenant: A, target: t, reason: 'complaint', source: 'fbl', expires: t === 'gone@x.com' ? 5 : null },
            1,
          )
        await store.add({ tenant: B, target: 'b@x.com', reason: 'complaint', source: 'fbl' }, 1)
        const p1 = await store.list({ tenant: A, limit: 2 }, 10)
        assert.deepEqual(
          p1.entries.map((e) => e.target),
          ['a@x.com', 'b@x.com'],
        )
        const p2 = await store.list({ tenant: A, limit: 2, after: p1.next as string }, 10)
        assert.deepEqual([p2.entries.map((e) => e.target), p2.next], [['c_1@x.com', 'd%@x.com'], null])
        assert.deepEqual(
          (await store.list({ tenant: A, reason: 'manual' }, 10)).entries.map((e) => e.target),
          ['a@x.com'],
        )
        assert.deepEqual(
          (await store.list({ tenant: A, search: 'C_' }, 10)).entries.map((e) => e.target),
          ['c_1@x.com'],
        )
        assert.deepEqual(
          (await store.list({ tenant: A, search: '%' }, 10)).entries.map((e) => e.target),
          ['d%@x.com'],
        )
        assert.equal((await store.list({ tenant: A, limit: 0 }, 10)).entries.length, 1)
        assert.equal(await store.remove(A, 'a@x.com'), true)
        assert.equal(await store.remove(A, 'a@x.com'), false)
        assert.deepEqual(
          (await store.list({ tenant: B }, 10)).entries.map((e) => e.target),
          ['b@x.com'],
        )
      } finally {
        await done()
      }
    })

    it('counts hard bounces within a window and purges what expired', async () => {
      const { store, done } = await open()
      try {
        assert.equal(await store.countBounce(A, 'Bob@x.com', 0, DAY), 1)
        assert.equal(await store.countBounce(A, 'bob@x.com', DAY / 2, DAY), 2)
        assert.equal(await store.countBounce(B, 'bob@x.com', DAY / 2, DAY), 1)
        // the first bounce is a window old: the count starts again
        assert.equal(await store.countBounce(A, 'bob@x.com', DAY, DAY), 1)
        await store.clearBounces(A, 'BOB@x.com')
        assert.equal(await store.countBounce(A, 'bob@x.com', DAY, DAY), 1)
        await store.add({ tenant: A, target: 'e@x.com', reason: 'bounce', source: 'bounce', expires: 10 }, 1)
        await store.purge(3 * DAY, DAY)
        assert.equal(await store.countBounce(A, 'bob@x.com', 3 * DAY, DAY), 1)
        assert.equal(await store.countBounce(B, 'bob@x.com', 3 * DAY, DAY), 1)
        assert.deepEqual(await store.check(A, ['e@x.com'], 5), [null])
      } finally {
        await done()
      }
    })

    it('keeps the first value of a meta key', async () => {
      const { store, done } = await open()
      try {
        assert.equal(await store.meta('k', () => 'one'), 'one')
        assert.equal(await store.meta('k', () => 'two'), 'one')
      } finally {
        await done()
      }
    })
  })
}

behaves('SQLite', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-suppression-'))
  const store = new SuppressionStore(sqliteDb(path.join(dir, 'sub', 'suppression.sqlite')))
  return {
    store,
    async done() {
      await store.close()
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
})

const pgServer = lazyPostgres()
after(() => pgServer.stop())

behaves('Postgres', async () => {
  const url = await pgServer.url()
  const schema = freshSchema()
  const store = new SuppressionStore(await postgresDb(url, schema))
  return {
    store,
    async done() {
      await store.close()
      await dropSchema(url, schema)
    },
  }
})

describe('postgresDb', () => {
  it('refuses a schema name that needs quoting', async () => {
    await assert.rejects(postgresDb('postgres://127.0.0.1:1/x', 'Bad-Name'), { code: 'CONFIG_INVALID' })
  })
  it('closes its pool when the database cannot be reached', async () => {
    await assert.rejects(postgresDb('postgres://u:p@127.0.0.1:1/x', 'ok_name'))
  })
})
