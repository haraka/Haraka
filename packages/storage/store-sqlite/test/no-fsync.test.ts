import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import type { AccountId } from '@haraka/core'
import { accountFile, createSqliteDriver, openAccountDb, startStoreProcesses } from '@haraka/store-sqlite'

const ALICE = 'alice' as AccountId
const INIT = { mailboxes: [{ name: 'INBOX', specialUse: [] }] }

const synchronousOf = (db: DatabaseSync) =>
  Number((db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous)

for (const fsync of [true, false]) {
  it(`fsync ${fsync}: account files run synchronous ${fsync ? 'FULL' : 'OFF'}; syncFile ${fsync ? 'syncs' : 'returns at once'}`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-nofsync-'))
    const driver = createSqliteDriver({ dir, fsync, fullfsync: true })
    try {
      const db = openAccountDb(path.join(dir, 'a.sqlite'), { fsync, fullfsync: true })
      assert.equal(synchronousOf(db), fsync ? 2 : 0)
      db.close()
      await driver.createAccount(ALICE, INIT)
      await driver.open(ALICE)
      const missing = path.join(dir, 'missing')
      if (fsync) await assert.rejects(driver.syncFile(missing), { code: 'ENOENT' })
      else await driver.syncFile(missing)
    } finally {
      await driver.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
}

it('store processes take fsync = false', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-nofsync-'))
  const procs = await startStoreProcesses({
    dir: path.join(dir, 'm'),
    socketDir: path.join(dir, 's'),
    count: 1,
    fsync: false,
  })
  const client = procs.client()
  try {
    await client.syncFile(path.join(dir, 'missing'))
    await client.createAccount(ALICE, INIT)
    assert.ok(fs.existsSync(accountFile(path.join(dir, 'm'), ALICE)))
  } finally {
    await client.close()
    await procs.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
