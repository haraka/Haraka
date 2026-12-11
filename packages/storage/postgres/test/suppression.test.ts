import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { dropSchema, freshSchema, lazyPostgres, terminateClients } from '../../../../conformance/store/postgres.ts'
import { postgresSuppressionDb } from '../src/index.ts'

const server = lazyPostgres()
after(() => server.stop())

describe('postgresSuppressionDb', () => {
  it('refuses a schema name that needs quoting', async () => {
    await assert.rejects(postgresSuppressionDb('postgres://127.0.0.1:1/x', 'Bad-Name'), { code: 'CONFIG_INVALID' })
  })
  it('closes its pool when the database cannot be reached', async () => {
    await assert.rejects(postgresSuppressionDb('postgres://u:p@127.0.0.1:1/x', 'ok_name'))
  })
  it('replaces idle connections the server ends', async () => {
    const url = await server.url()
    const schema = freshSchema()
    const db = await postgresSuppressionDb(url, schema)
    try {
      await terminateClients(url)
      await waitFor(
        () =>
          db.query('SELECT 1 AS n').then(
            () => true,
            () => undefined,
          ),
        'the pool reconnects',
      )
    } finally {
      await db.close()
      await dropSchema(url, schema)
    }
  })
})
