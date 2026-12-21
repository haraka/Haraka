import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { FilesError } from '#files'
import { createSqliteDriver } from '#store-sqlite'
import { collect } from '../../../../../conformance/store/kit.ts'

const code = (c: string) => (err: unknown) => err instanceof FilesError && err.code === c
const INIT = { mailboxes: [{ name: 'INBOX', specialUse: [] }] }

it("sqlite files: a missing account file, another process's account, deleting what is not there", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-files-driver-'))
  try {
    const driver = createSqliteDriver({ dir })
    await assert.rejects(driver.files.open('ghost' as AccountId, false), code('FILES_NO_NODE'))
    await driver.files.deleteAccount('ghost' as AccountId)
    const aborted = AbortSignal.abort()
    await assert.rejects(driver.files.open('ghost' as AccountId, false, aborted), { name: 'AbortError' })
    await assert.rejects(driver.files.deleteAccount('ghost' as AccountId, aborted), { name: 'AbortError' })
    const foreign = createSqliteDriver({ dir, owns: () => false })
    await assert.rejects(foreign.files.open('ghost' as AccountId, true), code('FILES_UNAVAILABLE'))
    await driver.close()
    await foreign.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('sqlite files: opening without a seed reads an unseeded account, a seed makes the root once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-files-driver-'))
  try {
    const driver = createSqliteDriver({ dir })
    await driver.createAccount('a' as AccountId, INIT)
    await driver.createAccount('b' as AccountId, INIT)
    const plain = await driver.files.open('a' as AccountId, false)
    assert.equal(await plain.token(), 0n)
    const seeded = await driver.files.open('a' as AccountId, true)
    const again = await driver.files.open('a' as AccountId, true)
    assert.equal(await again.token(), await seeded.token())
    assert.equal((await again.root()).id, 'root')
    assert.deepEqual((await collect(driver.files.accounts())).toSorted(), ['a', 'b'])
    await driver.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
