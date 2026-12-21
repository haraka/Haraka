import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { StoreError } from '#store'
import { accountFile, createSqliteDriver, runStoreProcess, SCHEMA_VERSION, startStoreProcesses } from '#store-sqlite'
import { createMemoryBlobStore } from '#store'
import { writeV4 } from '../../../../../conformance/store/sqlite.ts'
import { UPGRADE_DATASET } from '../../../../../conformance/store/upgrade-kit.ts'
import { start } from '../../../haraka/test/support.ts'

const version = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  } finally {
    db.close()
  }
}

/** Sets the version in the file itself: closing the last connection checkpoints the WAL into it. */
function setVersion(file: string, v: number) {
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA user_version = ${v}`)
  db.close()
}

/** `count` account stores at schema 4, none of them opened by anything. */
async function installAt4(count: number): Promise<{ dir: string; files: string[] }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-boot-migrate-'))
  await writeV4(dir, createMemoryBlobStore())
  const first = accountFile(dir, UPGRADE_DATASET.account)
  const files = [first]
  for (let i = 1; i < count; i++) {
    const copy = accountFile(dir, `user${i}` as AccountId)
    fs.mkdirSync(path.dirname(copy), { recursive: true })
    fs.copyFileSync(first, copy)
    files.push(copy)
  }
  return { dir, files }
}

const cleanup = (dir: string) => fs.rmSync(dir, { recursive: true, force: true })

describe('boot migration of the SQLite account stores', () => {
  it('migrates every store that is behind, logs progress and one summary, and leaves current ones alone', async () => {
    const { dir, files } = await installAt4(5)
    try {
      const lines: string[] = []
      const driver = createSqliteDriver({ dir, log: (l) => lines.push(l), progressEvery: 2 })
      assert.deepEqual(await driver.migrate(), { from: 4, to: SCHEMA_VERSION })
      for (const f of files) assert.equal(version(f), SCHEMA_VERSION, f)
      assert.equal(lines.length, 3)
      assert.match(lines[0] as string, /2 account stores migrated/)
      assert.match(lines[1] as string, /4 account stores migrated/)
      assert.match(lines[2] as string, /migrated 5 of 5 account stores to schema 5 in \d+ ms/)
      lines.length = 0
      assert.deepEqual(await driver.migrate(), { from: SCHEMA_VERSION, to: SCHEMA_VERSION })
      assert.deepEqual(lines, [])
      await driver.close()
    } finally {
      cleanup(dir)
    }
  })

  it('reads the version from the file header and opens no store that is current', async () => {
    const { dir, files } = await installAt4(2)
    try {
      const driver = createSqliteDriver({ dir })
      await driver.migrate()
      // a current store cut after its header page cannot be opened: migrating it would fail if it were
      fs.truncateSync(files[1] as string, 100)
      await assert.rejects(createSqliteDriver({ dir }).open('user1' as AccountId))
      assert.deepEqual(await driver.migrate(), { from: SCHEMA_VERSION, to: SCHEMA_VERSION })
      await driver.close()
    } finally {
      cleanup(dir)
    }
  })

  it('still migrates a store restored at an old version when it is opened', async () => {
    const { dir, files } = await installAt4(1)
    try {
      const driver = createSqliteDriver({ dir })
      await driver.open(UPGRADE_DATASET.account)
      assert.equal(version(files[0] as string), SCHEMA_VERSION)
      await driver.close()
    } finally {
      cleanup(dir)
    }
  })

  it('fails with the file named when a store is newer than the server, corrupt, or too short', async () => {
    for (const [what, make, code] of [
      ['newer', (f: string) => setVersion(f, 99), 'STORE_SCHEMA'],
      ['corrupt', (f: string) => fs.writeFileSync(f, Buffer.alloc(4096, 7)), 'STORE_CORRUPT'],
      ['short', (f: string) => fs.writeFileSync(f, 'SQLite'), 'STORE_CORRUPT'],
    ] as const) {
      const { dir, files } = await installAt4(2)
      try {
        make(files[1] as string)
        const driver = createSqliteDriver({ dir })
        await assert.rejects(
          driver.migrate(),
          (err: unknown) =>
            err instanceof StoreError &&
            err.code === code &&
            err.message.includes(files[1] as string) &&
            !err.message.includes('\n'),
          what,
        )
        await driver.close()
      } finally {
        cleanup(dir)
      }
    }
  })

  it('a store process migrates its accounts before it serves, and refuses to start on a bad file', async () => {
    const { dir, files } = await installAt4(3)
    try {
      const socket = path.join(dir, 's.sock')
      const stop = await runStoreProcess({ dir, socket, index: 0, count: 1 })
      for (const f of files) assert.equal(version(f), SCHEMA_VERSION, f)
      await stop()
      setVersion(files[2] as string, 99)
      await assert.rejects(runStoreProcess({ dir, socket, index: 0, count: 1 }), /newer than this server/)
    } finally {
      cleanup(dir)
    }
  })

  it('store processes under a supervisor are ready only after their shard is migrated', async () => {
    const { dir, files } = await installAt4(1)
    try {
      const procs = await startStoreProcesses({ dir, socketDir: path.join(dir, 'sock'), count: 1 })
      assert.equal(version(files[0] as string), SCHEMA_VERSION)
      await procs.close()
      setVersion(files[0] as string, 99)
      await assert.rejects(startStoreProcesses({ dir, socketDir: path.join(dir, 'sock'), count: 1 }), /before ready/)
    } finally {
      cleanup(dir)
    }
  })

  it('the store service migrates before the server is up, in this process and with store processes', async () => {
    for (const count of [0, 1]) {
      const { dir, files } = await installAt4(2)
      try {
        const store = {
          main: { driver: 'sqlite', blob: 'memory', search: 'none' },
          sqlite: { dir },
          processes: { count },
        }
        const s = await start({ services: ['store'], store })
        for (const f of files) assert.equal(version(f), SCHEMA_VERSION, `${count}: ${f}`)
        if (count === 0) assert.match(s.log.text(), /migrated 2 of 2 account stores to schema 5/)
        await s.stop()
        setVersion(files[1] as string, 99)
        await assert.rejects(start({ services: ['store'], store }))
      } finally {
        cleanup(dir)
      }
    }
  })
})
