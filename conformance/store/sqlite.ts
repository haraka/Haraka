import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { BlobId } from 'haraka/core'
import { type BlobStore, createMemoryBlobStore } from 'haraka-suite/store'
import { accountFile, createSqliteDriver, SCHEMA_VERSION } from '#suite/store-sqlite/index'
import { buildFixtureIndex } from './fixture-index.ts'
import { event } from './groupware-fixture.ts'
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

/** What the version 4 fixture holds besides the upgrade dataset: a calendar with one event, and sharing rows. */
export const V4_EXTRAS = {
  calendar: { id: 'C1', name: 'default', displayName: 'Calendar' },
  event: { id: 'O1', name: 'meeting.ics', uid: 'meeting@example.com' },
  sharingKey: 'cal/C1/acl',
  seenBy: 'bob',
}

/**
 * Writes UPGRADE_DATASET and V4_EXTRAS with the frozen v4 DDL and v4's row format (message index split over
 * `message_index`, `message_search` and `message_body`, as V1_TO_V2 left it).
 */
export async function writeV4(dir: string, blobs: BlobStore): Promise<void> {
  const d = UPGRADE_DATASET
  const file = accountFile(dir, d.account)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(fs.readFileSync(path.join(FROZEN, 'schema-v4.sql'), 'utf8'))
  db.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 4')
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
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO message (mailbox, uid, email_id, thread_id, blob, size, internal_date, save_date, flags, seen, deleted, modseq)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?)`,
        )
        .run(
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
        )
      const idx = JSON.stringify(index)
      db.prepare("INSERT INTO message_index (id, idx) VALUES (?, json_remove(?, '$.text.body'))").run(
        lastInsertRowid,
        idx,
      )
      db.prepare(
        `INSERT INTO message_search (id, subject, from_text, to_text, cc_text, bcc_text, headers, sent_date, date_header)
         VALUES (?1, ?2 ->> '$.text.subject', ?2 ->> '$.text.from', ?2 ->> '$.text.to', ?2 ->> '$.text.cc',
           ?2 ->> '$.text.bcc', ?2 -> '$.text.headers', ?2 ->> '$.sort.date', ?2 ->> '$.envelope.date')`,
      ).run(lastInsertRowid, idx)
      db.prepare("INSERT INTO message_body (id, body) VALUES (?1, ?2 ->> '$.text.body')").run(lastInsertRowid, idx)
    }
  }
  for (const name of d.subscriptions) db.prepare('INSERT INTO subscription VALUES (?)').run(name)
  const x = V4_EXTRAS
  const ev = event({ uid: x.event.uid, summary: 'Meeting' })
  db.prepare('UPDATE gw_account SET token = 2, seeded = 1, storage = ? WHERE id = 1').run(ev.bytes.length)
  db.prepare(
    'INSERT INTO gw_collection (id, kind, name, props, sync_token, created_token) VALUES (?, ?, ?, ?, 2, 1)',
  ).run(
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
  )
  db.prepare(
    `INSERT INTO gw_object (id, collection, name, uid, component, floating, span_start, window_start, window_end, etag,
       schedule_tag, content_type, data, parsed, modseq, created_token)
     VALUES (?, ?, ?, ?, 'VEVENT', 0, ?, ?, ?, '"e1"', NULL, 'text/calendar', ?, ?, 2, 2)`,
  ).run(
    x.event.id,
    x.calendar.id,
    x.event.name,
    x.event.uid,
    ev.parsed.index.start,
    ev.parsed.index.window.start,
    ev.parsed.index.window.end,
    ev.bytes,
    JSON.stringify(ev.parsed),
  )
  db.prepare('INSERT INTO gw_sharing VALUES (?, ?)').run(x.sharingKey, '{"bob":"lr"}')
  db.prepare('INSERT INTO user_subscription VALUES (?, ?)').run(x.seenBy, 'INBOX')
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
    {
      version: 4,
      async create() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-t2s-sqlite-v4-'))
        const blobs = createMemoryBlobStore()
        await writeV4(dir, blobs)
        return instance(dir, blobs)
      },
    },
  ],
}
