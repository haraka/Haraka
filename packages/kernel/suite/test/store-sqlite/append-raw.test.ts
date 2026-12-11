import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { AccountId, MailboxId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  StoreError,
  type StoreEvent,
  uidSet,
} from '#store'
import { MAX_FRAME_BYTES, startStoreProcesses } from '../../src/store-sqlite/index.ts'

const ORIGIN = { protocol: 'deliver' as const, session: null }
const ALICE = 'alice@example.com' as AccountId

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(Buffer.from(c))
  return Buffer.concat(chunks).toString('utf8')
}

describe('combined appendRaw RPC path', () => {
  it('writes blob, indexes message, and appends in one store-process RPC', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-append-raw-'))
    const procs = await startStoreProcesses({
      dir: path.join(root, 'accounts'),
      socketDir: path.join(root, 's'),
      count: 2,
      pack: { dir: path.join(root, 'pack') },
    })
    const client = procs.client()
    const notifier = createInProcessNotifier()
    const events: StoreEvent[] = []
    const svc = createStoreService({
      driver: client,
      blobs: client.blobs as NonNullable<typeof client.blobs>,
      notifier,
      indexer: messageIndexer,
      maxMessageSize: 1024,
      quota: async () => ({ storage: 2048, messages: 10 }),
      onEvent: (e) => events.push(e),
    })
    try {
      await svc.ensureAccount(ALICE)
      const s = await svc.open(ALICE)
      const appendRaw = s.appendRaw
      assert.ok(appendRaw)
      const inbox = (await s.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId

      const raw1 = Buffer.from('Message-ID: <m1@example.com>\r\nSubject: Raw One\r\n\r\nhello raw 1\r\n')
      const raw2 = Buffer.from(
        'Message-ID: <m2@example.com>\r\nIn-Reply-To: <m1@example.com>\r\nSubject: Re: Raw One\r\n\r\nhello raw 2\r\n',
      )
      const r1 = await appendRaw(inbox, [{ raw: raw1, flags: ['\\Seen'], internalDate: 1_700_000_000_000 }], ORIGIN)
      const r2 = await appendRaw(inbox, [{ raw: raw2, flags: [], internalDate: 1_700_000_001_000 }], ORIGIN)
      assert.equal(r1.uids.length, 1)
      assert.equal(r2.uids.length, 1)
      assert.equal(events.filter((e) => e.hook === 'message_appended').length, 2)

      // Verify stored metadata, thread joining, and blob readability
      const metas = []
      for await (const page of s.fetchMeta(
        inbox,
        uidSet([...r1.uids, ...r2.uids]),
        ['blob', 'size', 'flags', 'ids', 'index'],
        {},
      ))
        metas.push(...page)
      assert.equal(metas.length, 2)
      assert.equal(metas[0]?.index?.envelope.subject, 'Raw One')
      assert.equal(metas[0]?.threadId, metas[1]?.threadId)
      assert.equal(
        await readAll(
          await s.openPart({
            blob: metas[0]?.blob as NonNullable<(typeof metas)[0]['blob']>,
            start: 0,
            end: metas[0]?.size as number,
          }),
        ),
        raw1.toString('utf8'),
      )

      // Multi-message batch in one call
      const r3 = await appendRaw(
        inbox,
        [
          { raw: Buffer.from('Subject: B1\r\n\r\none\r\n'), flags: [], internalDate: 1_700_000_002_000 },
          { raw: Buffer.from('Subject: B2\r\n\r\ntwo\r\n'), flags: [], internalDate: 1_700_000_003_000 },
        ],
        ORIGIN,
      )
      assert.equal(r3.uids.length, 2)

      // Enforces maxMessageSize
      await assert.rejects(
        appendRaw(inbox, [{ raw: Buffer.alloc(2000, 0x41), flags: [], internalDate: Date.now() }], ORIGIN),
        (err: unknown) => err instanceof StoreError && err.code === 'STORE_TOO_BIG',
      )

      // Enforces quota
      await assert.rejects(
        appendRaw(
          inbox,
          [
            { raw: Buffer.alloc(900, 0x41), flags: [], internalDate: Date.now() },
            { raw: Buffer.alloc(900, 0x42), flags: [], internalDate: Date.now() },
            { raw: Buffer.alloc(900, 0x43), flags: [], internalDate: Date.now() },
          ],
          ORIGIN,
        ),
        (err: unknown) => err instanceof StoreError && err.code === 'STORE_OVER_QUOTA',
      )

      assert.equal((await svc.verify(ALICE)).ok, true)
      await s.close()
    } finally {
      await svc.close()
      await notifier.close()
      await client.close()
      await procs.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('appends a message larger than the default RPC frame cap when max_message_size allows it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-append-raw-'))
    const maxMessageSize = MAX_FRAME_BYTES + 8 * 1024 * 1024
    const procs = await startStoreProcesses({
      dir: path.join(root, 'accounts'),
      socketDir: path.join(root, 's'),
      count: 1,
      pack: { dir: path.join(root, 'pack') },
      maxMessageSize,
    })
    const client = procs.client()
    const notifier = createInProcessNotifier()
    const svc = createStoreService({
      driver: client,
      blobs: client.blobs as NonNullable<typeof client.blobs>,
      notifier,
      indexer: messageIndexer,
      maxMessageSize,
    })
    try {
      await svc.ensureAccount(ALICE)
      const s = await svc.open(ALICE)
      const inbox = (await s.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
      const raw = Buffer.concat([
        Buffer.from('Subject: big\r\n\r\n'),
        Buffer.alloc(MAX_FRAME_BYTES, `${'x'.repeat(78)}\r\n`),
      ])
      const appendRaw = s.appendRaw as NonNullable<typeof s.appendRaw>
      const r = await appendRaw(inbox, [{ raw, flags: [], internalDate: Date.now() }], ORIGIN)
      assert.equal(r.uids.length, 1)
      assert.equal((await s.status(inbox)).messages, 1)
      await s.close()
    } finally {
      await svc.close()
      await notifier.close()
      await client.close()
      await procs.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('omits appendRaw on drivers without a shard blob store so callers fall back cleanly', async () => {
    const driver = createMemoryDriver()
    const blobs = createMemoryBlobStore()
    const notifier = createInProcessNotifier()
    const svc = createStoreService({ driver, blobs, notifier, indexer: messageIndexer })
    try {
      await svc.ensureAccount(ALICE)
      const s = await svc.open(ALICE)
      assert.equal(s.appendRaw, undefined)
      await s.close()
    } finally {
      await svc.close()
      await notifier.close()
      await blobs.close()
      await driver.close()
    }
  })
})
