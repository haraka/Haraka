import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, BlobId, MailboxId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  type BlobStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  StoreError,
} from '../../src/store/index.ts'

function shardedMemoryBlobs(
  shardOf: (account: AccountId) => number,
  count: number,
): {
  readonly shards: readonly BlobStore[]
  readonly store: BlobStore
} {
  const shards = Array.from({ length: count }, () => createMemoryBlobStore())
  const store: BlobStore = {
    name: 'sharded-memory',
    forAccount: (account) => shards[shardOf(account)] as BlobStore,
    writer: (signal) => (shards[0] as BlobStore).writer(signal),
    async get(id, range, signal) {
      for (const s of shards) if (await s.has(id, signal)) return s.get(id, range, signal)
      throw new StoreError('BLOB_NOT_FOUND', `blob ${id} not found`)
    },
    async has(id, signal) {
      for (const s of shards) if (await s.has(id, signal)) return true
      return false
    },
    async size(id, signal) {
      for (const s of shards) {
        const n = await s.size(id, signal)
        if (n !== null) return n
      }
      return null
    },
    async delete(id, signal) {
      for (const s of shards) await s.delete(id, signal)
    },
    async *list(signal) {
      const seen = new Set<BlobId>()
      for (const s of shards) {
        for await (const page of s.list(signal)) {
          const fresh = page.filter((id) => !seen.has(id))
          for (const id of fresh) seen.add(id)
          if (fresh.length) yield fresh
        }
      }
    },
    async sweep(referenced, opts, signal) {
      let removed = 0
      let bytes = 0
      for (const s of shards) {
        const r = await s.sweep(referenced, opts, signal)
        removed += r.removed
        bytes += r.bytes
      }
      return { removed, bytes }
    },
    async close() {
      for (const s of shards) await s.close()
    },
  }
  return { shards, store }
}

const ORIGIN = { protocol: 'imap' as const, session: null }
const ALICE = 'alice@example.com' as AccountId
const BOB = 'bob@example.com' as AccountId

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

describe('StoreService with per-account sharded BlobStore', () => {
  it('routes blobWriter, openPart, verify and cross-shard append cleanly', async () => {
    const { shards, store: blobs } = shardedMemoryBlobs((a) => (a === ALICE ? 0 : 1), 2)
    const driver = createMemoryDriver()
    const notifier = createInProcessNotifier()
    const svc = createStoreService({ driver, blobs, notifier, indexer: messageIndexer })
    try {
      await svc.ensureAccount(ALICE)
      await svc.ensureAccount(BOB)
      const a = await svc.open(ALICE)
      const b = await svc.open(BOB)
      const aInbox = (await a.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
      const bInbox = (await b.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId

      // Write under ALICE -> stored ONLY in shard 0
      const raw = 'Subject: cross-shard\r\n\r\nhello bob\r\n'
      const w = a.blobWriter()
      await w.write(Buffer.from(raw))
      const written = await w.commit()
      assert.equal(await (shards[0] as BlobStore).has(written.id), true)
      assert.equal(await (shards[1] as BlobStore).has(written.id), false)
      await a.append(aInbox, [{ blob: written, flags: [], internalDate: Date.now() }], ORIGIN)

      // Append the same blob id under BOB (as MailView.copyFrom / JMAP Email/copy does) -> copied into shard 1
      await b.append(
        bInbox,
        [{ blob: { id: written.id, size: written.size, created: false }, flags: [], internalDate: Date.now() }],
        ORIGIN,
      )
      assert.equal(await (shards[1] as BlobStore).has(written.id), true)

      // Delete from shard 0: BOB still reads from shard 1 and verify(BOB) passes
      await (shards[0] as BlobStore).delete(written.id)
      assert.equal(await readStream(await b.openPart({ blob: written.id, start: 0, end: written.size })), raw)
      assert.equal((await svc.verify(BOB)).ok, true)
      assert.equal((await svc.verify(ALICE)).ok, false)

      // Missing blob across all shards still fails with BLOB_NOT_FOUND
      await assert.rejects(
        b.append(
          bInbox,
          [{ blob: { id: '0'.repeat(64) as BlobId, size: 10, created: false }, flags: [], internalDate: Date.now() }],
          ORIGIN,
        ),
        (err: unknown) => err instanceof StoreError && err.code === 'BLOB_NOT_FOUND',
      )

      await a.close()
      await b.close()
    } finally {
      await svc.close()
      await notifier.close()
      await blobs.close()
      await driver.close()
    }
  })

  it('aborts target writer if cross-shard copy fails mid-stream', async () => {
    const shard0 = createMemoryBlobStore()
    const shard1 = createMemoryBlobStore()
    let aborted = false
    const failingShard1: BlobStore = {
      ...shard1,
      writer() {
        return {
          async write() {
            throw new StoreError('BLOB_IO', 'disk full')
          },
          async commit() {
            throw new Error('unreachable')
          },
          async abort() {
            aborted = true
          },
        }
      },
    }
    const blobs: BlobStore = {
      ...shard0,
      forAccount: (a) => (a === ALICE ? shard0 : failingShard1),
    }
    const driver = createMemoryDriver()
    const notifier = createInProcessNotifier()
    const svc = createStoreService({ driver, blobs, notifier, indexer: messageIndexer })
    try {
      await svc.ensureAccount(ALICE)
      await svc.ensureAccount(BOB)
      const a = await svc.open(ALICE)
      const b = await svc.open(BOB)
      const bInbox = (await b.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
      const w = a.blobWriter()
      await w.write(Buffer.from('Subject: fail\r\n\r\nbody\r\n'))
      const written = await w.commit()
      await assert.rejects(
        b.append(bInbox, [{ blob: written, flags: [], internalDate: Date.now() }], ORIGIN),
        (err: unknown) => err instanceof StoreError && err.code === 'BLOB_IO',
      )
      assert.equal(aborted, true)
      await a.close()
      await b.close()
    } finally {
      await svc.close()
      await notifier.close()
      await shard0.close()
      await shard1.close()
      await driver.close()
    }
  })
})
