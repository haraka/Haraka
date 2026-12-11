import { HarakaError } from '@haraka/core'
import { type Db, SUPPRESSION_SCHEMA } from '@haraka/suppression'
import pg from 'pg'

const SAFE_NAME = /^[a-z_][a-z0-9_]{0,62}$/
/** SQLSTATEs of two processes creating the same object at once: the loser runs the DDL again. */
const RACED = new Set(['23505', '42P06', '42P07', '42710', '40001'])

/** The suppression list in Postgres, in its own schema; BIGINT columns come back as numbers. */
export async function postgresSuppressionDb(url: string, schema: string): Promise<Db> {
  if (!SAFE_NAME.test(schema)) throw new HarakaError('CONFIG_INVALID', `suppression schema ${schema} is not [a-z_0-9]`)
  const pool = new pg.Pool({ connectionString: url, max: 4, options: `-c search_path=${schema}` })
  // an idle client whose server went away emits 'error'; the next query reconnects and its caller sees the error
  pool.on('error', () => {})
  for (let attempt = 0; ; attempt++) {
    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
      await pool.query(SUPPRESSION_SCHEMA)
      break
    } catch (err) {
      if (attempt >= 5 || !RACED.has(String((err as { code?: unknown }).code))) {
        await pool.end()
        throw err
      }
    }
  }
  return {
    async query(sql, params = []) {
      let n = 0
      const text = sql.replace(/\?/g, () => `$${++n}`)
      return (await pool.query(text, params as unknown[])).rows as Awaited<ReturnType<Db['query']>>
    },
    close: () => pool.end(),
  }
}
