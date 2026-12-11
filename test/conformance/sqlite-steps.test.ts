import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import type { AccountId, BlobId } from 'haraka/core'
import { createSqliteDriver } from '#suite/store-sqlite/index'
import { buildFixtureIndex } from '../../conformance/store/fixture-index.ts'
import { message } from '../../conformance/store/kit.ts'
import { main } from '../../conformance/store/sqlite-steps.ts'

it('the store step benchmark times every engine step of the M4 commands', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4t-steps-'))
  try {
    const driver = createSqliteDriver({ dir })
    await driver.createAccount('perf' as AccountId, { mailboxes: [{ name: 'INBOX', specialUse: [] }] })
    const d = await driver.open('perf' as AccountId)
    const inbox = (await d.mailboxes())[0]?.id as never
    await d.append(
      inbox,
      Array.from({ length: 30 }, (_, i) => {
        const text = message(i, { Subject: i % 3 ? 'note' : 'quarterly report', From: 'Kofi Okafor <k@example.org>' })
        const blob = `b${i}` as BlobId
        return {
          blob,
          index: buildFixtureIndex(Buffer.from(text), blob, 0),
          flags: i % 2 ? ['\\Seen'] : [],
          internalDate: 0,
        }
      }),
    )
    await driver.close()
    assert.throws(() => main([]), /--dir/)
    const report = main(['--dir', dir, '--runs', '1', '--page', '7', '--message-id', '<m4@'])
    const by = Object.fromEntries(report.map((r) => [r.name, r]))
    assert.equal(by.status?.results, 30)
    assert.equal(by.uids?.results, 30)
    assert.deepEqual([by['meta 1:* flags']?.results, by['meta 1:* flags']?.steps], [30, 5])
    assert.equal(by['search subject']?.results, 10)
    assert.equal(by['search from']?.results, 30)
    assert.equal(by['search message-id']?.results, 1)
    assert.equal(by['search unseen']?.results, 15)
    assert.ok(report.every((r) => r.totalMs >= r.longestStepMs && r.steps > 0))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
