import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { BlobId } from 'haraka/core'
import { type BlobStore, createMemoryBlobStore } from 'haraka-suite/store'
import { createPostgresDriver, SCHEMA_VERSION } from '@haraka/postgres/store'
import pg from 'pg'
import { docker, runDetached } from '../lib/docker.ts'
import { buildFixtureIndex } from './fixture-index.ts'
import type { StoreHarness, StoreInstance } from './kit.ts'
import { UPGRADE_DATASET } from './upgrade-kit.ts'
import { testImage } from '../lib/test-images.ts'

const FROZEN = path.join(
  import.meta.dirname,
  '..',
  '..',
  'packages',
  'storage',
  'postgres',
  'test',
  'store',
  'fixtures',
)

export interface PostgresServer {
  readonly url: string
  stop(): Promise<void>
}

/** Connects until the server answers; the image's init phase listens on the socket only, so TCP means ready. */
export async function waitForPostgres(url: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const client = new pg.Client({ connectionString: url })
    client.on('error', () => {})
    try {
      await client.connect()
      await client.query('SELECT 1')
      await client.end()
      return
    } catch (err) {
      await client.end().catch(() => {})
      if (Date.now() > deadline) throw err
      await new Promise((r) => setTimeout(r, 200))
    }
  }
}

/** A throwaway `postgres:17` on 127.0.0.1 with a random free port, data on tmpfs; `stop` removes the container. */
export async function startPostgres(image = testImage('postgres:17'), bin = 'docker'): Promise<PostgresServer> {
  const c = await runDetached(
    'haraka-v4-t2s-pg',
    [
      '-e',
      'POSTGRES_PASSWORD=haraka',
      '-p',
      '127.0.0.1::5432',
      '--tmpfs',
      '/var/lib/postgresql/data',
      image,
      '-c',
      'max_connections=300',
    ],
    bin,
  )
  try {
    const port = (await docker(['port', c.name, '5432/tcp'], bin)).trim().split('\n')[0]?.split(':').at(-1)
    const url = `postgres://postgres:haraka@127.0.0.1:${port}/postgres`
    await waitForPostgres(url)
    return { url, stop: () => c.stop() }
  } catch (err) {
    await c.stop()
    throw err
  }
}

/** One container per test file, started by the first `url()`. */
export function lazyPostgres(): { url(): Promise<string>; stop(): Promise<void> } {
  let server: Promise<PostgresServer> | undefined
  return {
    async url() {
      server ??= startPostgres()
      return (await server).url
    },
    stop: async () => (server ? (await server).stop() : undefined),
  }
}

export const freshSchema = () => `t_${randomBytes(6).toString('hex')}`

/** Ends every other client connection to the server at `url`, as a restart or an administrator would. */
export async function terminateClients(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`,
    )
  } finally {
    await client.end()
  }
}

export async function dropSchema(url: string, schema: string): Promise<void> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  await client.end()
}

function instance(url: string, schema: string, blobs: BlobStore, pageSize?: number): StoreInstance {
  const make = () => createPostgresDriver({ connectionString: url, schema, ...(pageSize ? { pageSize } : {}) })
  let driver = make()
  return {
    blobs,
    get driver() {
      return driver
    },
    async restart() {
      await driver.close()
      driver = make()
      return { driver, blobs }
    },
    async destroy() {
      await driver.close()
      await dropSchema(url, schema)
    },
  }
}

/** Writes UPGRADE_DATASET with the frozen v1 DDL and v1's row format into `schema`. */
export async function writeV1(url: string, schema: string, blobs: BlobStore): Promise<void> {
  const d = UPGRADE_DATASET
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(`CREATE SCHEMA ${schema}`)
    await client.query(`SET search_path = ${schema}`)
    await client.query(fs.readFileSync(path.join(FROZEN, 'schema-v1.sql'), 'utf8'))
    await client.query('CREATE TABLE schema_version (version integer NOT NULL)')
    await client.query('INSERT INTO schema_version VALUES (1)')
    const messages = d.mailboxes.flatMap((mb) => mb.messages)
    const { rows } = await client.query(
      `INSERT INTO accounts (name, modseq, uid_validity, trimmed_below, next_mailbox, storage, messages)
       VALUES ($1, $2, $3, 1, 3, $4, $5) RETURNING aid`,
      [
        d.account,
        d.modseq,
        d.uidValidity,
        messages.reduce((n, m) => n + Buffer.byteLength(m.text), 0),
        messages.length,
      ],
    )
    const aid = rows[0].aid as string
    for (const mb of d.mailboxes) {
      await client.query(
        `INSERT INTO mailboxes (aid, id, name, special_use, uid_validity, uid_next, highest_modseq, modseq, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 0)`,
        [aid, mb.id, mb.name, mb.specialUse, mb.uidValidity, mb.uidNext, d.modseq],
      )
      for (const m of mb.messages) {
        const w = blobs.writer()
        await w.write(Buffer.from(m.text))
        const blob = (await w.commit()).id as BlobId
        const index = buildFixtureIndex(Buffer.from(m.text), blob, m.internalDate)
        await client.query(
          `INSERT INTO messages (aid, mailbox, uid, email_id, thread_id, blob, size, internal_date, save_date, sent_date,
             flags, flags_lower, modseq, index)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, $9, $10, $11, $12, $13)`,
          [
            aid,
            mb.id,
            m.uid,
            `E${mb.id}.${m.uid}`,
            `T${mb.id}.${m.uid}`,
            blob,
            index.size,
            m.internalDate,
            index.sort.date,
            m.flags,
            m.flags.map((f) => f.toLowerCase()),
            d.modseq,
            JSON.stringify(index),
          ],
        )
      }
    }
    for (const name of d.subscriptions) await client.query('INSERT INTO subscriptions VALUES ($1, $2)', [aid, name])
  } finally {
    await client.end()
  }
}

/** store-postgres, one fresh schema per instance in the server `url()` names; blobs in memory. */
export function postgresHarness(url: () => Promise<string>): StoreHarness {
  return {
    name: 'postgres',
    durable: true,
    schemaVersion: SCHEMA_VERSION,
    async open(opts = {}) {
      const inst = instance(await url(), freshSchema(), createMemoryBlobStore(), opts.pageSize)
      await inst.driver.migrate()
      return inst
    },
    fixtures: [
      {
        version: 1,
        async create() {
          const schema = freshSchema()
          const blobs = createMemoryBlobStore()
          await writeV1(await url(), schema, blobs)
          return instance(await url(), schema, blobs)
        },
      },
    ],
  }
}
