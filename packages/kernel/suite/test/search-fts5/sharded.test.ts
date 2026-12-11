import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { AccountId, MailboxId, MessageId, Uid } from 'haraka/core'
import { searchShardOf, startFts5Process } from '../../src/search-fts5/index.ts'

function pickDistinctShards(count: number): [AccountId, AccountId] {
  let a: AccountId | null = null
  let b: AccountId | null = null
  for (let i = 0; i < 100 && (!a || !b); i++) {
    const id = `acct${i}@example.com` as AccountId
    const s = searchShardOf(id, count)
    if (s === 0 && !a) a = id
    if (s === 1 && !b) b = id
  }
  assert.ok(a && b)
  return [a, b]
}

describe('sharded FTS5 search process pool', () => {
  it('forks shards lazily by account hash, indexes in parallel across distinct PIDs, and closes cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-fts5-shards-'))
    const pool = startFts5Process({ dir, shards: 2 })
    try {
      // Lazy: zero child processes forked until first account call
      assert.deepEqual(pool.pids(), [null, null])
      assert.equal(pool.pid(), null)

      const [acct0, acct1] = pickDistinctShards(2)
      const mb = 'mb1' as MailboxId
      const [w0, w1] = await Promise.all([
        pool.apply(acct0, {
          since: 0n,
          through: 1n,
          docs: [
            {
              id: 'm1' as MessageId,
              text: {
                subject: 'alpha shard zero',
                from: 'a@test',
                to: 'u0@test',
                cc: '',
                bcc: '',
                headers: [],
                attachmentNames: [],
                languages: [],
                truncated: false,
                body: 'quasar',
              },
            },
          ],
          placements: [{ op: 'add', mailbox: mb, uid: 1 as Uid, id: 'm1' as MessageId }],
        }),
        pool.apply(acct1, {
          since: 0n,
          through: 1n,
          docs: [
            {
              id: 'm2' as MessageId,
              text: {
                subject: 'beta shard one',
                from: 'b@test',
                to: 'u1@test',
                cc: '',
                bcc: '',
                headers: [],
                attachmentNames: [],
                languages: [],
                truncated: false,
                body: 'nebula',
              },
            },
          ],
          placements: [{ op: 'add', mailbox: mb, uid: 2 as Uid, id: 'm2' as MessageId }],
        }),
      ])
      assert.equal(w0, 1n)
      assert.equal(w1, 1n)

      const pids = pool.pids()
      assert.equal(pids.length, 2)
      assert.ok(pids[0] !== null && pids[1] !== null)
      assert.notEqual(pids[0], pids[1], 'accounts on different shards run in separate FTS5 processes')
      assert.equal(pool.pid(), pids[0])

      // Verify watermark & candidates per shard
      assert.equal(await pool.watermark(acct0), 1n)
      assert.equal(await pool.watermark(acct1), 1n)
      const hits0 = []
      for await (const page of pool.candidates(acct0, mb, { op: 'and', terms: [{ field: 'body', value: 'quasar' }] }))
        hits0.push(...page)
      assert.deepEqual(hits0, [{ mailbox: mb, uid: 1 }])

      const hits1 = []
      for await (const page of pool.candidates(acct1, mb, { op: 'and', terms: [{ field: 'body', value: 'nebula' }] }))
        hits1.push(...page)
      assert.deepEqual(hits1, [{ mailbox: mb, uid: 2 }])

      // Reset one account without affecting the other
      await pool.reset(acct0)
      assert.equal(await pool.watermark(acct0), 0n)
      assert.equal(await pool.watermark(acct1), 1n)
    } finally {
      await pool.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
