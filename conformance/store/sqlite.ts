import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { BlobId } from 'haraka/core'
import { type BlobStore, createMemoryBlobStore } from 'haraka-suite/store'
import { accountFile, createSqliteDriver, SCHEMA_VERSION } from '#suite/store-sqlite/index'
import { buildFixtureIndex } from './fixture-index.ts'
import type { StoreHarness, StoreInstance } from './kit.ts'
import { UPGRADE_DATASET } from './upgrade-kit.ts'

const FROZEN = path.join(
  import.meta.dirname,
  '..',
  '..',
  'packages',
  'kernel',
  'suite',
  'test',
  'store-sqlite',
  'fixtures',
)

function instance(dir: string, blobs: BlobStore, pageSize?: number): StoreInstance {
  const make = () => createSqliteDriver({ dir, ...(pageSize ? { pageSize } : {}) })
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
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Writes UPGRADE_DATASET with a frozen schema version's DDL and that version's row format. */
async function writeV1(dir: string, blobs: BlobStore): Promise<void> {
  const d = UPGRADE_DATASET
  const file = accountFile(dir, d.account)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(fs.readFileSync(path.join(FROZEN, 'schema-v1.sql'), 'utf8'))
  db.exec('PRAGMA user_version = 1')
  db.prepare('INSERT INTO account VALUES (1, ?, ?, ?, 1, 3, ?, ?)').run(
    d.account,
    d.modseq,
    d.uidValidity,
    d.mailboxes.reduce((n, mb) => n + mb.messages.reduce((s, m) => s + Buffer.byteLength(m.text), 0), 0),
    d.mailboxes.reduce((n, mb) => n + mb.messages.length, 0),
  )
  for (const mb of d.mailboxes) {
    db.prepare('INSERT INTO mailbox VALUES (?, ?, ?, ?, ?, ?, ?, 0)').run(
      mb.id,
      mb.name,
      JSON.stringify(mb.specialUse),
      mb.uidValidity,
      mb.uidNext,
      d.modseq,
      1,
    )
    for (const m of mb.messages) {
      const w = blobs.writer()
      await w.write(Buffer.from(m.text))
      const blob = (await w.commit()).id as BlobId
      const index = buildFixtureIndex(Buffer.from(m.text), blob, m.internalDate)
      db.prepare(
        `INSERT INTO message (mailbox, uid, email_id, thread_id, blob, size, internal_date, save_date, flags, seen, deleted, modseq, idx)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?, ?)`,
      ).run(
        mb.id,
        m.uid,
        `E${mb.id}.${m.uid}`,
        `T${mb.id}.${m.uid}`,
        blob,
        index.size,
        m.internalDate,
        JSON.stringify(m.flags),
        m.flags.includes('\\Seen') ? 1 : 0,
        d.modseq,
        JSON.stringify(index),
      )
    }
  }
  for (const name of d.subscriptions) db.prepare('INSERT INTO subscription VALUES (?)').run(name)
  db.close()
}

/** store-sqlite in-process (nodes=0), one temporary directory per instance. */
export const sqliteHarness: StoreHarness = {
  name: 'sqlite',
  durable: true,
  schemaVersion: SCHEMA_VERSION,
  async open(opts = {}) {
    return instance(
      fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-t2s-sqlite-')),
      createMemoryBlobStore(),
      opts.pageSize,
    )
  },
  fixtures: [
    {
      version: 1,
      async create() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-t2s-sqlite-v1-'))
        const blobs = createMemoryBlobStore()
        await writeV1(dir, blobs)
        return instance(dir, blobs)
      },
    },
  ],
}
