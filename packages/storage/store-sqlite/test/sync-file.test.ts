import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import { createSqliteDriver, startStoreProcesses } from '@haraka/store-sqlite'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'h4-blobpack-sf-'))

for (const fullfsync of [false, true]) {
  it(`syncFile fsyncs a file in-process (fullfsync ${fullfsync}) and fails for a missing one`, async () => {
    const root = tmp()
    const driver = createSqliteDriver({ dir: root, fullfsync })
    try {
      const files = Array.from({ length: 10 }, (_, i) => path.join(root, `seg${i}`))
      for (const f of files) fs.writeFileSync(f, 'bytes')
      await Promise.all([...files, ...files].map((f) => driver.syncFile(f)))
      await assert.rejects(driver.syncFile(path.join(root, 'missing')), { code: 'ENOENT' })
    } finally {
      await driver.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

it('syncFile through a store process', async () => {
  const root = tmp()
  const procs = await startStoreProcesses({
    dir: path.join(root, 'm'),
    socketDir: path.join(root, 's'),
    count: 2,
    fullfsync: true,
  })
  const client = procs.client()
  try {
    const file = path.join(root, 'seg')
    fs.writeFileSync(file, 'bytes')
    await client.syncFile(file)
    await assert.rejects(client.syncFile(path.join(root, 'missing')))
  } finally {
    await client.close()
    await procs.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/** A WAL-mode file with rows only in its WAL; true once they are in the main file. */
function walOnly(file: string): { db: DatabaseSync; inMain: () => boolean } {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v); INSERT INTO t VALUES (1)')
  return {
    db,
    inMain: () => {
      const copy = `${file}.copy`
      fs.copyFileSync(file, copy)
      const c = new DatabaseSync(copy)
      try {
        return c.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 't'").get()?.n === 1
      } finally {
        c.close()
      }
    },
  }
}

it("checkpointFile copies another SQLite file's WAL into it, in-process and through a store process", async () => {
  const root = tmp()
  const driver = createSqliteDriver({ dir: root })
  const procs = await startStoreProcesses({ dir: path.join(root, 'm'), socketDir: path.join(root, 's'), count: 1 })
  const client = procs.client()
  try {
    for (const [name, checkpoint] of [
      ['a.sqlite', (f: string) => driver.checkpointFile(f)],
      ['b.sqlite', (f: string) => client.checkpointFile(f)],
    ] as const) {
      const file = path.join(root, name)
      const w = walOnly(file)
      assert.equal(w.inMain(), false)
      await checkpoint(file)
      await checkpoint(file)
      assert.equal(w.inMain(), true)
      w.db.close()
    }
  } finally {
    await client.close()
    await procs.close()
    await driver.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
