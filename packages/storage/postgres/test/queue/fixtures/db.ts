import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../../../conformance/store/postgres.ts'

/** YugabyteDB refuses a DDL that races another (40001) and asks for it to run again. */
async function dropWithRetry(url: string, schema: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await dropSchema(url, schema)
    } catch (err) {
      if (attempt >= 5 || (err as { code?: unknown }).code !== '40001') throw err
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)))
    }
  }
}

/**
 * The database the tests use: `HARAKA_QUEUE_PG_URL` when set (the YugabyteDB workflow points it at its container),
 * else one throwaway `postgres:17` container per test file.
 */
export function queueDb(): { url(): Promise<string>; stop(): Promise<void> } {
  const external = process.env.HARAKA_QUEUE_PG_URL
  return external ? { url: async () => external, stop: async () => {} } : lazyPostgres()
}

/** What a store opens: the database, a fresh schema, and a directory for the bodies. */
export interface QueueRef {
  readonly url: string
  readonly schema: string
  readonly dir: string
}

export async function freshQueue(url: string): Promise<QueueRef & { destroy(): Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-pg-'))
  const schema = freshSchema()
  return {
    url,
    schema,
    dir,
    async destroy() {
      await dropWithRetry(url, schema)
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
}

/** One statement against `ref`'s schema, outside any store. */
export async function sql<R extends pg.QueryResultRow = Record<string, unknown>>(
  ref: QueueRef,
  text: string,
  values: unknown[] = [],
): Promise<R[]> {
  const client = new pg.Client({ connectionString: ref.url, options: `-c search_path=${ref.schema}` })
  await client.connect()
  try {
    return (await client.query<R>(text, values)).rows
  } finally {
    await client.end()
  }
}
