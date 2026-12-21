import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import type { AccountId } from 'haraka/core'
import type { CollectionId } from '#groupware'
import { createMemoryBlobStore } from '#store'
import { accountFile, createSqliteDriver, SCHEMA_VERSION } from '#store-sqlite'
import { collect } from '../../../../../conformance/store/kit.ts'
import { UPGRADE_DATASET } from '../../../../../conformance/store/upgrade-kit.ts'
import { V4_EXTRAS, writeV4 } from '../../../../../conformance/store/sqlite.ts'

const user = (file: string) =>
  Number((new DatabaseSync(file).prepare('PRAGMA user_version').get() as { user_version: number }).user_version)

/** Every table of a file with its row count and a digest of its rows, by table name. */
function snapshot(file: string, only?: (table: string) => boolean): Map<string, { rows: number; digest: string }> {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as {
        name: string
      }[]
    )
      .map((r) => r.name)
      .filter((n) => !only || only(n))
    const out = new Map<string, { rows: number; digest: string }>()
    for (const name of tables) {
      const stmt = db.prepare(`SELECT * FROM "${name}"`)
      stmt.setReadBigInts(true)
      const rows = stmt
        .all()
        .map((r) =>
          JSON.stringify(r, (_k, v) =>
            typeof v === 'bigint' ? `${v}n` : v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v,
          ),
        )
        .sort()
      const hash = createHash('sha256')
      for (const r of rows)
        hash.update(
          JSON.stringify(r, (_k, v) =>
            typeof v === 'bigint' ? `${v}n` : v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v,
          ),
        )
      out.set(name, { rows: rows.length, digest: hash.digest('hex') })
    }
    return out
  } finally {
    db.close()
  }
}

it('sqlite: an account file at schema 4 migrates in place on first open and every existing row survives', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-files-up-'))
  try {
    await writeV4(dir, createMemoryBlobStore())
    const file = accountFile(dir, UPGRADE_DATASET.account)
    assert.equal(user(file), 4)
    const before = snapshot(file)
    assert.ok((before.get('message')?.rows ?? 0) > 0 && (before.get('gw_object')?.rows ?? 0) > 0)
    assert.ok(![...before.keys()].some((n) => n.startsWith('file_')))

    const driver = createSqliteDriver({ dir })
    const account = await driver.open(UPGRADE_DATASET.account)
    assert.ok((await account.mailboxes()).length > 0)
    await driver.close()

    assert.equal(user(file), SCHEMA_VERSION)
    assert.equal(SCHEMA_VERSION, 5)
    const after = snapshot(file)
    for (const [table, was] of before) assert.deepEqual(after.get(table), was, table)
    assert.deepEqual(
      [...after.keys()].filter((n) => !before.has(n)),
      ['file_account', 'file_acl', 'file_change', 'file_lock', 'file_node', 'file_subscription'],
    )
    for (const [table, got] of after)
      if (table.startsWith('file_') && table !== 'file_account') assert.equal(got.rows, 0, table)
    const db = new DatabaseSync(file, { readOnly: true })
    assert.deepEqual(
      db
        .prepare('PRAGMA integrity_check')
        .all()
        .map((r) => ({ ...r })),
      [{ integrity_check: 'ok' }],
    )
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    assert.deepEqual(
      { ...(db.prepare('SELECT * FROM file_account').get() as object) },
      { id: 1, token: 0, trimmed_below: 1, seeded: 0, storage: 0, nodes: 0 },
    )
    db.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('sqlite: calendars and sharing rows of a migrated account read back through the groupware driver', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-files-up-'))
  try {
    await writeV4(dir, createMemoryBlobStore())
    const driver = createSqliteDriver({ dir })
    const gw = await driver.groupware.open(UPGRADE_DATASET.account, null)
    const [calendar] = await gw.collections('calendar')
    assert.equal(calendar?.name, V4_EXTRAS.calendar.name)
    const [object] = await collect(gw.get(V4_EXTRAS.calendar.id as CollectionId, null, { data: true }))
    assert.equal(object?.name, V4_EXTRAS.event.name)
    assert.deepEqual(
      (await gw.sharingRows('cal/')).map((r) => r.key),
      [V4_EXTRAS.sharingKey],
    )
    await driver.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('sqlite: files are added lazily, one account file at a time, and an eager migrate takes the rest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-files-up-'))
  try {
    await writeV4(dir, createMemoryBlobStore())
    const other = UPGRADE_DATASET.account === ('bob' as AccountId) ? ('carol' as AccountId) : ('bob' as AccountId)
    fs.mkdirSync(path.dirname(accountFile(dir, other)), { recursive: true })
    fs.copyFileSync(accountFile(dir, UPGRADE_DATASET.account), accountFile(dir, other))
    const second = new DatabaseSync(accountFile(dir, other))
    second.prepare('UPDATE account SET name = ?').run(other)
    second.close()
    const driver = createSqliteDriver({ dir })
    await driver.open(UPGRADE_DATASET.account)
    assert.equal(user(accountFile(dir, UPGRADE_DATASET.account)), 5)
    assert.equal(user(accountFile(dir, other)), 4)
    assert.deepEqual(await driver.migrate(), { from: 4, to: 5 })
    assert.equal(user(accountFile(dir, other)), 5)
    assert.deepEqual(await driver.migrate(), { from: 5, to: 5 })
    await driver.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
