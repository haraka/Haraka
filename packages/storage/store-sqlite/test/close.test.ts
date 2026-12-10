import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import type { AccountId } from '@haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createStoreService,
} from '@haraka/store'
import { startStoreProcesses } from '@haraka/store-sqlite'
import { bounded } from '@haraka/testing'

it('close() stops the store processes while a client still holds connections to them', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4x-close-'))
  try {
    const procs = await startStoreProcesses({ dir: path.join(root, 'meta'), socketDir: path.join(root, 's'), count: 2 })
    const client = procs.client()
    const store = createStoreService({
      driver: client,
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    const groupware = createGroupwareService({
      driver: client.groupware,
      notifier: createInProcessNotifier(),
      ensureAccount: (account, signal) => store.ensureAccount(account, signal),
    })
    // enough accounts that both shards hold a connection
    for (const a of ['a', 'b', 'c', 'd']) await store.ensureAccount(`mail-${a}` as AccountId)
    for (const a of ['a', 'b', 'c', 'd']) await groupware.open(`gw-${a}` as AccountId)
    const children = procs.children()
    await bounded(procs.close(), 'StoreProcesses.close()')
    for (const c of children) assert.ok(c.exitCode !== null || c.signalCode !== null)
    await client.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
