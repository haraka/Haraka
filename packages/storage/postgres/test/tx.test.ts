import assert from 'node:assert/strict'
import { test } from 'node:test'
import type pg from 'pg'
import { inTransaction } from '../src/tx.ts'

/** A pool whose clients log their statements; `fail` throws for the statements it names. */
function fakePool(fail: (text: string, n: number) => unknown) {
  const log: string[] = []
  const released: unknown[] = []
  let n = 0
  const client = {
    query: async (text: string) => {
      log.push(text)
      const err = fail(text, n++)
      if (err) throw err
      return { rows: [] }
    },
    release: (err?: unknown) => void released.push(err),
    on: () => client,
    off: () => client,
  }
  return { pool: { connect: async () => client } as unknown as pg.Pool, log, released }
}

const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' })

test('a deadlock runs the transaction again; one wrapped as a cause counts too', async () => {
  let calls = 0
  const { pool, log, released } = fakePool(() => undefined)
  const out = await inTransaction(pool, { retries: 2 }, async () => {
    calls++
    if (calls === 1) throw deadlock()
    if (calls === 2) throw new Error('wrapped', { cause: deadlock() })
    return 'done'
  })
  assert.equal(out, 'done')
  assert.deepEqual(log, ['BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK', 'BEGIN', 'COMMIT'])
  assert.deepEqual(released, [undefined, undefined, undefined])
})

test('past its retries, or on any other error, the failure is thrown as it is', async () => {
  const { pool } = fakePool(() => undefined)
  const err = deadlock()
  await assert.rejects(
    inTransaction(pool, { retries: 0 }, async () => {
      throw err
    }),
    (e) => e === err,
  )
  const other = new Error('other')
  await assert.rejects(
    inTransaction(pool, { retries: 3 }, async () => {
      throw other
    }),
    (e) => e === other,
  )
})

test('a reader gets a read-only snapshot; a failed connect and an aborted signal run nothing', async () => {
  const { pool, log } = fakePool(() => undefined)
  await inTransaction(pool, { retries: 0, readOnly: true }, async () => undefined)
  assert.deepEqual(log, ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'COMMIT'])
  const refused = new Error('connect ECONNREFUSED')
  const down = { connect: async () => Promise.reject(refused) } as unknown as pg.Pool
  await assert.rejects(
    inTransaction(down, { retries: 1 }, async () => undefined),
    (e) => e === refused,
  )
  await assert.rejects(
    inTransaction(pool, { retries: 0 }, async () => undefined, AbortSignal.abort()),
    { name: 'AbortError' },
  )
})
