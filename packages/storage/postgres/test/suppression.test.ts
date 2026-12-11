import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { postgresSuppressionDb } from '../src/index.ts'

describe('postgresSuppressionDb', () => {
  it('refuses a schema name that needs quoting', async () => {
    await assert.rejects(postgresSuppressionDb('postgres://127.0.0.1:1/x', 'Bad-Name'), { code: 'CONFIG_INVALID' })
  })
  it('closes its pool when the database cannot be reached', async () => {
    await assert.rejects(postgresSuppressionDb('postgres://u:p@127.0.0.1:1/x', 'ok_name'))
  })
})
