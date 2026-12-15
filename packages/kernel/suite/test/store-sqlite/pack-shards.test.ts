import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import diagnostics_channel from 'node:diagnostics_channel'
import { describe, it } from 'node:test'
import type { AccountId, BlobId, MailboxId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import { type BlobStore, createInProcessNotifier, createStoreService, StoreError } from '#store'
import { waitFor } from '@haraka/testing'
import { createPackBlobStore } from '#blob-pack'
import {
  createSqliteDriver,
  createStoreClient,
  FrameReader,
  parseStoreProcessArgs,
  serveDriver,
  shardOf,
  SQLITE_CAPABILITIES,
  startStoreProcesses,
} from '../../src/store-sqlite/index.ts'

const ORIGIN = { protocol: 'imap' as const, session: null }

function pickTwoShards(count: number): [AccountId, AccountId] {
  let a: AccountId | null = null
  let b: AccountId | null = null
  for (let i = 0; i < 100 && (!a || !b); i++) {
    const id = `user${i}@example.com` as AccountId
    const s = shardOf(id, count)
    if (s === 0 && !a) a = id
    if (s === 1 && !b) b = id
  }
  assert.ok(a && b)
  return [a, b]
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(Buffer.from(c))
  return Buffer.concat(chunks)
}

describe('per-store-process blob-pack shards', () => {
  it('isolates pack shards per store process, supports streaming and cross-shard copy, verify and gc', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-pack-shards-'))
    const packDir = path.join(root, 'pack')
    const procs = await startStoreProcesses({
      dir: path.join(root, 'accounts'),
      socketDir: path.join(root, 's'),
      count: 2,
      pack: { dir: packDir, segmentBytes: 2 * 1024 * 1024, spoolBytes: 256 * 1024, batchBytes: 1024 * 1024 },
    })
    const client = procs.client()
    const notifier = createInProcessNotifier()
    try {
      const blobs = client.blobs as BlobStore
      assert.ok(blobs, 'StoreClient exposes sharded blobs when pack is configured')
      assert.equal(fs.existsSync(path.join(packDir, 'shard-0', 'index.sqlite')), true)
      assert.equal(fs.existsSync(path.join(packDir, 'shard-1', 'index.sqlite')), true)
      assert.equal(fs.existsSync(path.join(packDir, 'index.sqlite')), false)

      const [acct0, acct1] = pickTwoShards(2)
      const svc = createStoreService({
        driver: client,
        blobs,
        notifier,
        indexer: messageIndexer,
        gcGraceMs: 0,
      })
      try {
        await svc.ensureAccount(acct0)
        await svc.ensureAccount(acct1)
        const s0 = await svc.open(acct0)
        const s1 = await svc.open(acct1)
        const inbox0 = (await s0.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
        const inbox1 = (await s1.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId

        // 1. Small blob -> single-shot blob.put on shard 0 ONLY
        const small = Buffer.from('Subject: shard0\r\n\r\nhello shard 0\r\n')
        const w0 = s0.blobWriter()
        await w0.write(small)
        const b0 = await w0.commit()
        assert.equal(await blobs.forAccount?.(acct0).has(b0.id), true)
        assert.equal(await blobs.forAccount?.(acct1).has(b0.id), false)
        assert.equal(await blobs.has(b0.id), true)
        assert.equal(await blobs.size(b0.id), small.length)
        await s0.append(inbox0, [{ blob: b0, flags: [], internalDate: Date.now() }], ORIGIN)

        // 2. Large blob (> 512 KiB) -> streamed via blob.begin/chunk/commit on shard 1 ONLY
        const large = Buffer.concat([
          Buffer.from('Subject: large\r\n\r\n'),
          Buffer.alloc(700 * 1024, 0x41),
          Buffer.from('\r\n'),
        ])
        const w1 = s1.blobWriter()
        for (let off = 0; off < large.length; off += 200 * 1024)
          await w1.write(large.subarray(off, Math.min(large.length, off + 200 * 1024)))
        const b1 = await w1.commit()
        assert.equal(b1.size, large.length)
        assert.equal(await blobs.forAccount?.(acct1).has(b1.id), true)
        assert.equal(await blobs.forAccount?.(acct0).has(b1.id), false)
        await s1.append(inbox1, [{ blob: b1, flags: [], internalDate: Date.now() }], ORIGIN)
        const readLarge = await readAll(await s1.openPart({ blob: b1.id, start: 0, end: b1.size }))
        assert.equal(readLarge.equals(large), true)
        const slice = await readAll(await s1.openPart({ blob: b1.id, start: 9, end: 14 }))
        assert.equal(slice.toString('utf8'), 'large')

        // 3. Aborted buffered & streamed writers leave nothing behind
        const ab1 = s0.blobWriter()
        await ab1.write(Buffer.from('aborted-small'))
        await ab1.abort()
        await assert.rejects(ab1.commit(), (e: unknown) => e instanceof StoreError && e.code === 'BLOB_IO')

        const ab2 = s0.blobWriter()
        await ab2.write(Buffer.alloc(600 * 1024, 0x42))
        await ab2.abort()

        // 4. Cross-shard append (acct0 -> acct1) copies blob from shard 0 into shard 1
        await s1.append(
          inbox1,
          [{ blob: { id: b0.id, size: b0.size, created: false }, flags: [], internalDate: Date.now() }],
          ORIGIN,
        )
        assert.equal(await blobs.forAccount?.(acct1).has(b0.id), true)

        // Delete from shard 0 directly; acct1 still reads b0 cleanly and verify(acct1) is ok
        await blobs.forAccount?.(acct0).delete(b0.id)
        assert.equal(await blobs.forAccount?.(acct0).has(b0.id), false)
        assert.equal((await readAll(await s1.openPart({ blob: b0.id, start: 0, end: b0.size }))).equals(small), true)
        assert.equal((await svc.verify(acct1)).ok, true)

        // 5. Unreferenced blob is swept by gc()
        const orphanW = blobs.forAccount?.(acct0).writer() as ReturnType<BlobStore['writer']>
        await orphanW.write(Buffer.from('orphan bytes'))
        const orphan = await orphanW.commit()
        assert.equal(await blobs.has(orphan.id), true)
        // list() yields deduped union across shards
        const listed = new Set<BlobId>()
        for await (const page of blobs.list()) for (const id of page) listed.add(id)
        assert.equal(listed.has(orphan.id), true)
        assert.equal(listed.has(b0.id), true)
        assert.equal(listed.has(b1.id), true)
        // Missing blob throws BLOB_NOT_FOUND
        await assert.rejects(
          blobs.get('0'.repeat(64) as BlobId),
          (e: unknown) => e instanceof StoreError && e.code === 'BLOB_NOT_FOUND',
        )
        assert.equal(await blobs.size('0'.repeat(64) as BlobId), null)

        // gcGraceMs 0 sweeps blobs touched before the sweep's Date.now(): let the clock pass the orphan's write
        const wrote = Date.now()
        await waitFor(() => Date.now() > wrote, 'the clock to pass the orphan write')
        const swept = await svc.gc()
        assert.ok(swept.removed >= 1)
        assert.equal(await blobs.has(orphan.id), false)
        assert.equal(await blobs.forAccount?.(acct1).has(b0.id), true)
        assert.equal(await blobs.forAccount?.(acct1).has(b1.id), true)

        await s0.close()
        await s1.close()
      } finally {
        await svc.close()
      }
    } finally {
      await notifier.close()
      await client.close()
      await procs.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('handles stream cancel, abort signals, top-level blobs helpers, CLI args and blob errors', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-pack-shards-err-'))
    try {
      // parseStoreProcessArgs with all pack flags
      const parsed = parseStoreProcessArgs([
        '--dir',
        path.join(root, 'accounts'),
        '--socket',
        path.join(root, 's.sock'),
        '--index',
        '1',
        '--count',
        '2',
        '--pack-dir',
        path.join(root, 'pack'),
        '--pack-segment-bytes',
        '1048576',
        '--pack-spool-bytes',
        '65536',
        '--pack-batch-bytes',
        '262144',
        '--pack-compact-below',
        '0.4',
      ])
      assert.equal(parsed.pack?.segmentBytes, 1048576)
      assert.equal(parsed.pack?.compactBelow, 0.4)

      const procs = await startStoreProcesses({
        dir: path.join(root, 'accounts'),
        socketDir: path.join(root, 's'),
        count: 2,
        pack: { dir: path.join(root, 'pack'), compactBelow: 0.4 },
      })
      const client = procs.client()
      try {
        const blobs = client.blobs as BlobStore
        // Top-level writer + delete + close
        const w = blobs.writer()
        await w.write(Buffer.alloc(200 * 1024, 0x55))
        const committed = await w.commit()
        // Cancel with no $next in flight: the first chunk is already queued
        await (await blobs.get(committed.id)).cancel()
        // Early stream cancel ($return on binStreams)
        const s1 = await blobs.get(committed.id)
        const r1 = s1.getReader()
        assert.equal((await r1.read()).done, false)
        await r1.cancel()

        // Mid-stream AbortSignal
        const ac = new AbortController()
        const s2 = await blobs.get(committed.id, undefined, ac.signal)
        const r2 = s2.getReader()
        assert.equal((await r2.read()).done, false)
        ac.abort(new Error('stop'))
        await assert.rejects(async () => {
          while (!(await r2.read()).done) {}
        })

        // Writer commit aborted via signal
        const ac2 = new AbortController()
        const w2 = blobs.writer(ac2.signal)
        await w2.write(Buffer.from('aborted commit'))
        ac2.abort(new Error('cancelled'))
        await assert.rejects(w2.commit(), /cancelled/)

        await blobs.delete(committed.id)
        assert.equal(await blobs.has(committed.id), false)
        await blobs.close()
      } finally {
        await client.close()
        await procs.close()
      }

      // Failing BlobStore through serveDriver covers put-abort and mid-stream read errors
      const sock = path.join(root, 'fail.sock')
      const driver = createSqliteDriver({ dir: path.join(root, 'fail-accounts') })
      let abortedPut = false
      const failingBlobs: BlobStore = {
        name: 'failing',
        writer() {
          return {
            async write() {
              throw new StoreError('BLOB_IO', 'write boom')
            },
            async commit() {
              throw new Error('unreachable')
            },
            async abort() {
              abortedPut = true
            },
          }
        },
        async get() {
          let sent = false
          return new ReadableStream({
            pull(c) {
              if (!sent) {
                sent = true
                c.enqueue(new Uint8Array([1, 2, 3]))
              } else c.error(new StoreError('BLOB_IO', 'read boom'))
            },
          })
        },
        has: async () => true,
        size: async () => 3,
        delete: async () => {},
        async *list() {},
        sweep: async () => ({ removed: 0, bytes: 0 }),
        close: async () => {},
      }
      const srv = await serveDriver(driver, sock, { blobs: failingBlobs })
      const c = createStoreClient({ sockets: [sock], capabilities: SQLITE_CAPABILITIES, blobs: true })
      try {
        const b = c.blobs as BlobStore
        const w = b.writer()
        await w.write(Buffer.from('x'))
        await assert.rejects(w.commit(), (e: unknown) => e instanceof StoreError && e.code === 'BLOB_IO')
        assert.equal(abortedPut, true)

        const stream = await b.get('a'.repeat(64) as BlobId)
        const reader = stream.getReader()
        assert.equal((await reader.read()).done, false)
        await assert.rejects(reader.read(), (e: unknown) => e instanceof StoreError && e.code === 'BLOB_IO')
      } finally {
        await c.close()
        await new Promise((r) => srv.close(r))
        await driver.close()
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('streams a blob past the threshold in frames of about 512 KiB, however small the writes are', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-pack-frames-'))
    const procs = await startStoreProcesses({
      dir: path.join(root, 'accounts'),
      socketDir: path.join(root, 's'),
      count: 1,
      pack: { dir: path.join(root, 'pack') },
    })
    const methods: string[] = []
    const note = (m: unknown) => void methods.push((m as { method: string }).method)
    diagnostics_channel.subscribe('haraka:store:rpc', note)
    try {
      const blobs = procs.client().blobs as BlobStore
      const writer = blobs.writer()
      const chunk = Buffer.alloc(64 * 1024, 0x43)
      const total = 3 * 1024 * 1024
      for (let n = 0; n < total; n += chunk.length) await writer.write(chunk)
      const blob = await writer.commit()
      await new Promise((r) => setImmediate(r))
      assert.equal(blob.size, total)
      // 48 writes of 64 KiB: one frame per 512 KiB of them (the first carries a little more), not one per write
      const frames = methods.filter((m) => m === 'blob.chunk').length
      assert.ok(frames >= 5 && frames <= 7, `${frames} blob.chunk frames for 3 MiB in 64 KiB writes`)
      assert.equal(methods.includes('blob.begin'), true)
      assert.equal(methods.includes('blob.put'), false)
      assert.equal((await readAll(await blobs.get(blob.id))).length, total)
      // a small blob still goes out as one blob.put
      const small = blobs.writer()
      await small.write(Buffer.from('tiny'))
      await small.commit()
      await new Promise((r) => setImmediate(r))
      assert.equal(methods.includes('blob.put'), true)
    } finally {
      diagnostics_channel.unsubscribe('haraka:store:rpc', note)
      await procs.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('sends sweep victims a page at a time, so no frame grows with the shard', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-pack-sweep-'))
    const driver = createSqliteDriver({ dir: path.join(root, 'accounts') })
    const pack = await createPackBlobStore({ dir: path.join(root, 'pack'), pageSize: 50, fsync: false })
    const sock = path.join(root, 'store.sock')
    const relaySock = path.join(root, 'relay.sock')
    const server = await serveDriver(driver, sock, { blobs: pack })
    let largest = 0
    const net = await import('node:net')
    const relay = net.createServer((inbound) => {
      const outbound = net.connect(sock)
      const frames = new FrameReader()
      inbound.on('data', (chunk: Buffer) => {
        frames.push(chunk, (header) => {
          largest = Math.max(largest, Buffer.byteLength(header))
        })
        outbound.write(chunk)
      })
      outbound.pipe(inbound)
      inbound.on('close', () => outbound.destroy())
    })
    await new Promise<void>((r) => relay.listen(relaySock, r))
    const client = createStoreClient({ sockets: [relaySock], capabilities: SQLITE_CAPABILITIES, blobs: true })
    try {
      const blobs = client.blobs as BlobStore
      const ids: BlobId[] = []
      for (let i = 0; i < 600; i++) {
        const w = blobs.writer()
        await w.write(Buffer.from(`blob ${i}`))
        ids.push((await w.commit()).id)
      }
      const kept = new Set(ids.slice(0, 10))
      assert.deepEqual(await blobs.sweep((id) => kept.has(id), { graceMs: -1000 }), {
        removed: 590,
        bytes: ids.slice(10).reduce((n, _, i) => n + `blob ${i + 10}`.length, 0),
      })
      assert.equal(await pack.has(ids[0] as BlobId), true)
      assert.equal(await pack.has(ids[599] as BlobId), false)
      // 590 ids of 64 hex digits in one frame would be about 40 KB
      assert.ok(largest < 8 * 1024, `largest request frame ${largest} bytes`)
      assert.deepEqual(await blobs.sweep(() => true, { graceMs: -1000 }), { removed: 0, bytes: 0 })
      const stop = new AbortController()
      stop.abort(new Error('stopped'))
      await assert.rejects(
        blobs.sweep(() => false, { graceMs: -1000 }, stop.signal),
        /stopped/,
      )
      assert.equal(await pack.has(ids[9] as BlobId), true)
    } finally {
      await client.close()
      await new Promise((r) => relay.close(r))
      await new Promise((r) => server.close(r))
      await pack.close()
      await driver.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('lists the ids of every shard once each, in id order, without collecting them', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-pack-list-'))
    const sockets: string[] = []
    const shards: Awaited<ReturnType<typeof createPackBlobStore>>[] = []
    const servers: import('node:net').Server[] = []
    const driver = createSqliteDriver({ dir: path.join(root, 'accounts') })
    try {
      for (const i of [0, 1]) {
        const pack = await createPackBlobStore({ dir: path.join(root, `pack-${i}`), pageSize: 3, fsync: false })
        shards.push(pack)
        sockets.push(path.join(root, `s${i}.sock`))
        servers.push(await serveDriver(driver, sockets[i] as string, { blobs: pack }))
      }
      const put = async (shard: number, text: string) => {
        const w = (shards[shard] as BlobStore).writer()
        await w.write(Buffer.from(text))
        return (await w.commit()).id
      }
      const ids = new Set<BlobId>()
      for (let i = 0; i < 8; i++) ids.add(await put(i % 2, `blob ${i}`))
      await put(0, 'blob 1')
      await put(1, 'blob 0')
      const client = createStoreClient({ sockets, capabilities: SQLITE_CAPABILITIES, blobs: true })
      try {
        const blobs = client.blobs as BlobStore
        const listed: BlobId[] = []
        for await (const page of blobs.list()) listed.push(...page)
        assert.deepEqual(listed, [...ids].sort())
        for await (const page of blobs.list()) {
          assert.equal(page.length > 0, true)
          break
        }
        const id = [...ids][1] as BlobId
        assert.equal(await blobs.size(id), 'blob 1'.length)
        assert.equal(await blobs.size('f'.repeat(64) as BlobId), null)
        assert.equal((await readAll(await blobs.get(id))).toString(), 'blob 1')
        await assert.rejects(blobs.get('f'.repeat(64) as BlobId), (e: unknown) => e instanceof StoreError)
      } finally {
        await client.close()
      }
    } finally {
      for (const s of servers) await new Promise((r) => s.close(r))
      for (const p of shards) await p.close()
      await driver.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
