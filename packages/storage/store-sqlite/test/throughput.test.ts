import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import type { AccountId, BlobId, MailboxId } from '@haraka/core'
import { createSqliteDriver, createStoreClient, SQLITE_CAPABILITIES, serveDriver } from '@haraka/store-sqlite'
import { buildFixtureIndex } from '../../../../conformance/store/fixture-index.ts'
import { message } from '../../../../conformance/store/kit.ts'

const BLOB = 'a'.repeat(64) as BlobId
const BODY = 'x'.repeat(10 * 1024)
const APPENDS = 64

const turn = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Regression for the store-process APPEND rate with fullfsync: 10 KB messages make 13 KB requests, more than a macOS
 * unix socket buffers, and the F_FULLFSYNC used to run inside COMMIT on the loop, so every group held one call
 * (~160 msg/s). Requests that arrive during a sync must join one group per account. A FIFO passed to `syncFile`
 * holds the commit round open (opening it for reading blocks until a writer opens it), so the batching does not
 * depend on how fast the machine is; `conformance/blob/pack-bench.ts --full --fullfsync` measures the rate.
 */
for (const accounts of [1, 8]) {
  it(`fullfsync APPEND through the RPC batches across requests: ${accounts} account(s)`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-blobpack-tp-'))
    const driver = createSqliteDriver({ dir: root, fullfsync: true })
    const socket = path.join(root, 's.sock')
    const server = await serveDriver(driver, socket)
    const client = createStoreClient({ sockets: [socket], capabilities: SQLITE_CAPABILITIES })
    try {
      const targets: { d: Awaited<ReturnType<typeof client.open>>; inbox: MailboxId }[] = []
      for (let i = 0; i < accounts; i++) {
        const account = `tp${i}` as AccountId
        await client.createAccount(account, { mailboxes: [{ name: 'INBOX', specialUse: [] }] })
        const d = await client.open(account)
        targets.push({ d, inbox: ((await d.mailboxes()).find((m) => m.name === 'INBOX') as { id: MailboxId }).id })
      }
      let n = 0
      const append = (w: number) => {
        const target = targets[w % targets.length] as (typeof targets)[number]
        const bytes = Buffer.from(message(n++, {}, BODY))
        return target.d.append(target.inbox, [
          { blob: BLOB, index: buildFixtureIndex(bytes, BLOB, 0), flags: [], internalDate: 0 },
        ])
      }
      for (let w = 0; w < accounts; w++) await append(w)
      const probe = driver.stats()
      await append(0)
      const callsPerAppend = driver.stats().calls - probe.calls

      const fifo = path.join(root, 'hold.fifo')
      execFileSync('mkfifo', [fifo])
      // fsync of a FIFO fails on Linux; only the hold matters here
      const held = driver.syncFile(fifo).catch(() => undefined)
      await turn()
      const before = driver.stats()
      const appended = Promise.all(Array.from({ length: APPENDS }, (_, w) => append(w)))
      while (driver.stats().calls - before.calls < APPENDS * callsPerAppend) await turn()
      await (await fs.promises.open(fifo, 'w')).close()
      await held
      await appended

      const after = driver.stats()
      assert.deepEqual(
        { calls: after.calls - before.calls, commits: after.commits - before.commits },
        { calls: APPENDS * callsPerAppend, commits: accounts },
      )
    } finally {
      await client.close()
      await new Promise((r) => server.close(r))
      await driver.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}
