import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { BlobId } from 'haraka/core'
import { type BlobStore, createMemoryBlobStore } from 'haraka-suite/store'
import { createPostgresDriver, SCHEMA_VERSION } from '@haraka/postgres/store'
import pg from 'pg'
import { docker, runDetached } from '../lib/docker.ts'
import { buildFixtureIndex } from './fixture-index.ts'
import { event } from './groupware-fixture.ts'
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

/** What the version 4 fixture holds besides the upgrade dataset: a calendar with one event, and a sharing row. */
export const V4_EXTRAS = {
  calendar: { id: 'C1', name: 'default', displayName: 'Calendar' },
  event: { id: 'O1', name: 'meeting.ics', uid: 'meeting@example.com' },
  sharingKey: 'cal/C1/acl',
}

async function writeV4Extras(client: pg.Client): Promise<void> {
  const x = V4_EXTRAS
  const ev = event({ uid: x.event.uid, summary: 'Meeting' })
  const { rows } = await client.query(
    `INSERT INTO gw_accounts (name, token, seeded, storage) VALUES ($1, 2, true, $2) RETURNING gid`,
    [UPGRADE_DATASET.account, ev.bytes.length],
  )
  const gid = rows[0].gid as string
  await client.query(
    'INSERT INTO gw_collections (gid, id, kind, name, props, sync_token, created_token) VALUES ($1, $2, $3, $4, $5, 2, 1)',
    [
      gid,
      x.calendar.id,
      'calendar',
      x.calendar.name,
      JSON.stringify({
        role: 'default',
        displayName: x.calendar.displayName,
        description: null,
        color: null,
        sortOrder: 0,
        isSubscribed: true,
        isVisible: true,
        timeZone: null,
        components: ['VEVENT'],
        includeInAvailability: 'all',
        defaultAlertsWithTime: null,
        defaultAlertsWithoutTime: null,
        deadProperties: {},
      }),
    ],
  )
  await client.query(
    `INSERT INTO gw_objects (gid, id, collection, name, uid, component, floating, span_start, window_start, window_end,
       etag, schedule_tag, content_type, data, parsed, modseq, created_token)
     VALUES ($1, $2, $3, $4, $5, 'VEVENT', false, $6, $7, $8, '"e1"', NULL, 'text/calendar', $9, $10, 2, 2)`,
    [
      gid,
      x.event.id,
      x.calendar.id,
      x.event.name,
      x.event.uid,
      ev.parsed.index.start,
      ev.parsed.index.window.start,
      ev.parsed.index.window.end,
      Buffer.from(ev.bytes),
      JSON.stringify(ev.parsed),
    ],
  )
  await client.query('INSERT INTO gw_sharing (gid, key, value) VALUES ($1, $2, $3)', [
    gid,
    x.sharingKey,
    '{"bob":"lr"}',
  ])
}

/**
 * Writes UPGRADE_DATASET with a frozen DDL (`schema-v<version>.sql`) and its row format into `schema`; version 4 adds
 * V4_EXTRAS.
 */
export async function writeFrozen(url: string, schema: string, blobs: BlobStore, version: 1 | 4): Promise<void> {
  const d = UPGRADE_DATASET
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(`CREATE SCHEMA ${schema}`)
    await client.query(`SET search_path = ${schema}`)
    await client.query(fs.readFileSync(path.join(FROZEN, `schema-v${version}.sql`), 'utf8'))
    await client.query('CREATE TABLE schema_version (version integer NOT NULL)')
    await client.query('INSERT INTO schema_version VALUES ($1)', [version])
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
    if (version === 4) await writeV4Extras(client)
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
          await writeFrozen(await url(), schema, blobs, 1)
          return instance(await url(), schema, blobs)
        },
      },
      {
        version: 4,
        async create() {
          const schema = freshSchema()
          const blobs = createMemoryBlobStore()
          await writeFrozen(await url(), schema, blobs, 4)
          return instance(await url(), schema, blobs)
        },
      },
    ],
  }
}
