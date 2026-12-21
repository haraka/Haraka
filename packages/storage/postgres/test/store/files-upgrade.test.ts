import assert from 'node:assert/strict'
import { after, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { createMemoryBlobStore } from 'haraka-suite/store'
import pg from 'pg'
import { createPostgresDriver, SCHEMA_VERSION } from '#store'
import { collect } from '../../../../../conformance/store/kit.ts'
import {
  dropSchema,
  freshSchema,
  lazyPostgres,
  V4_EXTRAS,
  writeFrozen,
} from '../../../../../conformance/store/postgres.ts'
import { UPGRADE_DATASET } from '../../../../../conformance/store/upgrade-kit.ts'

const server = lazyPostgres()
after(() => server.stop())

/** Row count and a digest of the rows of every table of the schema, by table name. */
async function snapshot(client: pg.Client, schema: string): Promise<Map<string, { rows: number; digest: string }>> {
  const tables = (
    await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1",
      [schema],
    )
  ).rows.map((r) => r.table_name as string)
  const out = new Map<string, { rows: number; digest: string }>()
  for (const name of tables) {
    const { rows } = await client.query(
      `SELECT count(*)::int AS n, coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS digest FROM "${schema}"."${name}" t`,
    )
    out.set(name, { rows: rows[0].n, digest: rows[0].digest })
  }
  return out
}

it('postgres: a schema at version 4 migrates in place and every existing row survives', async () => {
  const url = await server.url()
  const schema = freshSchema()
  const blobs = createMemoryBlobStore()
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  const driver = createPostgresDriver({ connectionString: url, schema })
  try {
    await writeFrozen(url, schema, blobs, 4)
    const before = await snapshot(client, schema)
    assert.ok((before.get('messages')?.rows ?? 0) > 0 && (before.get('gw_objects')?.rows ?? 0) > 0)
    assert.ok(![...before.keys()].some((n) => n.startsWith('file_')))

    assert.deepEqual(await driver.migrate(), { from: 4, to: SCHEMA_VERSION })
    assert.equal(SCHEMA_VERSION, 5)
    assert.deepEqual((await client.query(`SELECT version FROM "${schema}".schema_version`)).rows, [{ version: 5 }])

    const after = await snapshot(client, schema)
    for (const [table, was] of before) if (table !== 'schema_version') assert.deepEqual(after.get(table), was, table)
    assert.deepEqual(
      [...after.keys()].filter((n) => !before.has(n)),
      ['file_accounts', 'file_acl', 'file_changes', 'file_locks', 'file_nodes', 'file_subscriptions'],
    )
    for (const [table, got] of after) if (table.startsWith('file_')) assert.equal(got.rows, 0, table)

    const gw = await driver.groupware.open(UPGRADE_DATASET.account as AccountId, null)
    const [object] = await collect(gw.get(V4_EXTRAS.calendar.id as never, null, { data: true }))
    assert.equal(object?.name, V4_EXTRAS.event.name)
    assert.deepEqual(
      (await gw.sharingRows('cal/')).map((r) => r.key),
      [V4_EXTRAS.sharingKey],
    )
  } finally {
    await driver.close()
    await client.end()
    await dropSchema(url, schema)
  }
})
