import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createLogger } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import pg from 'pg'
import { shapingEvent, shapingStoreConformance } from '../../../../conformance/outbound/shaping-kit.ts'
import { reportFromChild } from '../../../../conformance/outbound/shaping-report.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../conformance/store/postgres.ts'
import { createPostgresShapingBackend } from '../src/index.ts'

const db = lazyPostgres()
after(() => db.stop())

async function query(url: string, sql: string): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await client.query(sql)
  } finally {
    await client.end()
  }
}

shapingStoreConformance('postgres', {
  async cluster() {
    const url = await db.url()
    const schema = freshSchema()
    return {
      backend: (o) => createPostgresShapingBackend({ url, schema, ...o }),
      stored: async () => (await query(url, `SELECT count(*)::int AS n FROM ${schema}.overrides`)).rows[0].n,
      fromAnotherProcess: (e) =>
        reportFromChild(import.meta.resolve('../src/index.ts'), 'createPostgresShapingBackend', { url, schema }, e),
      async dropConnections() {
        await query(
          url,
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid()
             AND datname = current_database() AND application_name = ''`,
        )
      },
      destroy: () => dropSchema(url, schema),
    }
  },
  unreachable: (o) => createPostgresShapingBackend({ url: 'postgres://nobody@127.0.0.1:1/none', ...o }),
})

test('a schema name that needs quoting is refused', () => {
  assert.throws(() => createPostgresShapingBackend({ url: 'x', schema: 'Bad' }), /schema name/)
})

test('a report the database refuses is logged and rolled back', async () => {
  const lines: string[] = []
  const log = createLogger(
    { sinks: [{ format: 'json', write: (r) => void lines.push(`${r.level} ${r.msg}`) }], level: 'debug' },
    { scope: 'boot' },
  )
  const url = await db.url()
  const schema = freshSchema()
  const b = createPostgresShapingBackend({ url, schema, pollMs: 30, log })
  try {
    await b.ready
    await query(url, `ALTER TABLE ${schema}.hits ADD CONSTRAINT recent CHECK (at < 0)`)
    b.report(shapingEvent())
    await waitFor(() => (lines.some((l) => l.includes('violates check constraint')) ? true : undefined), 'the warning')
    assert.deepEqual(b.overrides(), [])
  } finally {
    b.close()
    await b.ended
    await dropSchema(url, schema)
  }
})

test('a warm-up count the database refuses is rolled back: nothing granted, logged', async () => {
  const lines: string[] = []
  const log = createLogger(
    { sinks: [{ format: 'json', write: (r) => void lines.push(`${r.level} ${r.msg}`) }], level: 'debug' },
    { scope: 'boot' },
  )
  const url = await db.url()
  const schema = freshSchema()
  const b = createPostgresShapingBackend({ url, schema, log })
  try {
    await b.ready
    await query(url, `ALTER TABLE ${schema}.warmup ADD CONSTRAINT small CHECK (sent < 2)`)
    const ask = { source: 'ip1', n: 2, perHour: null, perDay: 10 }
    assert.equal((await b.warmup(ask)).granted, 0)
    assert.match(lines.join('\n'), /violates check constraint/)
    assert.equal((await b.warmup({ ...ask, n: 1 })).granted, 1, 'the refused grant was not counted')
  } finally {
    b.close()
    await b.ended
    await dropSchema(url, schema)
  }
})

test('tables it could not make at start are made on a later poll', async () => {
  const url = await db.url()
  const schema = freshSchema()
  // a view where the table goes: the index on it fails until the view is dropped
  await query(url, `CREATE SCHEMA ${schema}; CREATE VIEW ${schema}.hits AS SELECT 'k'::text AS key, 0::bigint AS at`)
  const b = createPostgresShapingBackend({ url, schema, pollMs: 20 })
  try {
    await assert.rejects(b.ready)
    await query(url, `DROP VIEW ${schema}.hits`)
    b.report(shapingEvent({ threshold: 1 }))
    await waitFor(() => (b.overrides().length ? true : undefined), 'the override once the tables exist')
  } finally {
    b.close()
    await b.ended
    await dropSchema(url, schema)
  }
})
