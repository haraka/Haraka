import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AccountId, Modseq } from 'haraka/core'
import type pg from 'pg'
import { createPostgresSearchIndex, SCHEMA_VERSION } from '#search'

/** A pool of one client that answers every statement, until `fail` names one that throws. */
function fakePool(fail: (text: string) => Error | undefined) {
  const released: unknown[] = []
  const client = {
    query: async (text: string) => {
      const err = fail(text)
      if (err) throw err
      return { rows: [{ nspname: 'public', version: SCHEMA_VERSION, rel: 'docs_tsv', modseq: '0' }] }
    },
    release: (err?: unknown) => void released.push(err),
    on: () => client,
    off: () => client,
  }
  const pool = { connect: async () => client, query: client.query, on: () => pool, end: async () => {} }
  return { pool: pool as unknown as pg.Pool, released }
}

test('a failed apply reports its own error, and a client that cannot roll back leaves the pool', async () => {
  const cause = new Error('the statement failed')
  const lost = new Error('Connection terminated')
  let failing = false
  const { pool, released } = fakePool((text) => {
    if (!failing) return undefined
    if (text === 'ROLLBACK') return lost
    if (text.includes('watermark')) return cause
    return undefined
  })
  const index = await createPostgresSearchIndex({ pool })
  failing = true
  const batch = { since: 0n as Modseq, through: 1n as Modseq, placements: [], docs: [] }
  await assert.rejects(index.apply('alice' as AccountId, batch), (err) => err === cause)
  assert.equal(released.at(-1), lost)
})
