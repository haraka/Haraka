import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { BlobId } from 'haraka/core'
import { StoreError } from '#store'
import { waitFor } from '@haraka/testing'
import { listAll, putChunks, readAll } from '../../../../../conformance/store/blob-kit.ts'
import { createPackBlobStore, type PackBlobStoreOptions } from '../../src/blob-pack/index.ts'
import { Catalog } from '../../src/blob-pack/catalog.ts'
import { HEADER_BYTES } from '../../src/blob-pack/record.ts'

const dirs: string[] = []
after(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

async function tmpDir(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blobpack-'))
  dirs.push(d)
  return d
}

const open = (dir: string, o: Partial<PackBlobStoreOptions> = {}) => createPackBlobStore({ dir, ...o })
const put = (store: { writer: () => import('#store').BlobWriter }, bytes: Uint8Array) =>
  putChunks(store as never, [bytes])
const bytesOf = (label: string, size = 200) => Buffer.concat([Buffer.from(`${label}\n`), randomBytes(size)])
const DEAD = '1:0:dead'
/** A sweep with `graceMs: 0` takes blobs touched before its `Date.now()`; this waits until that covers every write. */
const afterWrites = () => {
  const last = Date.now()
  return waitFor(() => Date.now() > last, 'the clock to pass the last write')
}

function db(dir: string): DatabaseSync {
  return new DatabaseSync(path.join(dir, 'index.sqlite'))
}

async function segmentFiles(dir: string): Promise<string[]> {
  return (await fs.readdir(path.join(dir, 'segments'))).sort()
}

const segFile = (dir: string, id: number) => path.join(dir, 'segments', `${String(id).padStart(10, '0')}.seg`)

async function intact(store: Awaited<ReturnType<typeof open>>, id: BlobId, bytes: Uint8Array): Promise<void> {
  const got = await readAll(await store.get(id))
  assert.ok(got.equals(bytes), `${id} reads back`)
}

const rowOf = (d: DatabaseSync, id: BlobId) =>
  d.prepare('SELECT segment, "offset", length FROM blobs WHERE id = ?').get(Buffer.from(id, 'hex')) as {
    segment: number
    offset: number
    length: number
  }

describe('blob-pack', () => {
  it('checks an unknown blob without the catalog write lock another process holds', async () => {
    const dir = await tmpDir()
    const catalog = new Catalog(path.join(dir, 'index.sqlite'))
    const other = db(dir)
    try {
      catalog.db.exec('PRAGMA busy_timeout = 0')
      other.exec('BEGIN IMMEDIATE')
      assert.equal(catalog.touch(randomBytes(32), Date.now()), false)
    } finally {
      other.exec('ROLLBACK')
      other.close()
      catalog.db.close()
    }
  })

  it('rotates segments and reads every blob and range back', async () => {
    const dir = await tmpDir()
    const store = await open(dir, { segmentBytes: 2048 })
    const written = new Map<BlobId, Buffer>()
    for (let i = 0; i < 40; i++) {
      const bytes = bytesOf(`rotate ${i}`, 300)
      written.set((await put(store, bytes)).id, bytes)
    }
    assert.ok((await segmentFiles(dir)).length > 3)
    for (const [id, bytes] of written) {
      await intact(store, id, bytes)
      assert.ok((await readAll(await store.get(id, { start: 5, end: 50 }))).equals(bytes.subarray(5, 50)))
    }
    const report = await store.verify()
    assert.deepEqual(report.problems, [])
    assert.equal(report.blobs, 40)
    await store.close()
    await store.close()
  })

  it('dedups concurrent commits of the same bytes: one created, the rest not', async () => {
    const store = await open(await tmpDir())
    const bytes = bytesOf('same')
    const results = await Promise.all(Array.from({ length: 5 }, () => put(store, bytes)))
    assert.equal(results.filter((r) => r.created).length, 1)
    assert.equal(new Set(results.map((r) => r.id)).size, 1)
    assert.deepEqual(await listAll(store), [results[0]?.id])
    await store.close()
  })

  it('spools a large blob to tmp and removes the spool after commit', async () => {
    const dir = await tmpDir()
    const store = await open(dir, { spoolBytes: 1000 })
    const bytes = randomBytes(10_000)
    const w = store.writer()
    for (let i = 0; i < bytes.length; i += 700) await w.write(bytes.subarray(i, i + 700))
    assert.equal((await fs.readdir(path.join(dir, 'tmp'))).length, 1)
    const { id } = await w.commit()
    assert.deepEqual(await fs.readdir(path.join(dir, 'tmp')), [])
    await intact(store, id, bytes)
    await store.close()
  })

  it('refuses commits after close', async () => {
    const store = await open(await tmpDir())
    const w = store.writer()
    await w.write(bytesOf('late'))
    await store.close()
    await assert.rejects(w.commit(), (e) => e instanceof StoreError && e.code === 'BLOB_IO')
  })

  it('rejects a batch it cannot write with BLOB_IO and recovers on the next commit', async () => {
    const dir = await tmpDir()
    const store = await open(dir)
    await fs.chmod(path.join(dir, 'segments'), 0o500)
    try {
      await assert.rejects(put(store, bytesOf('denied')), (e) => e instanceof StoreError && e.code === 'BLOB_IO')
    } finally {
      await fs.chmod(path.join(dir, 'segments'), 0o700)
    }
    const bytes = bytesOf('allowed')
    await intact(store, (await put(store, bytes)).id, bytes)
    await store.close()
  })

  it('indexes the fsynced tail of a dead writer, drops a torn record and seals the segment', async () => {
    const dir = await tmpDir()
    let store = await open(dir)
    const kept = bytesOf('kept')
    const lost = bytesOf('index row lost')
    const a = await put(store, kept)
    const b = await put(store, lost)
    await store.close()
    const d = db(dir)
    const row = rowOf(d, b.id)
    // The index lost b's commit: the segment is still active at a's end and its owner is gone.
    d.prepare('DELETE FROM blobs WHERE id = ?').run(Buffer.from(b.id, 'hex'))
    d.prepare('UPDATE segments SET state = ?, owner = ?, "end" = ? WHERE id = ?').run(
      'active',
      DEAD,
      row.offset,
      row.segment,
    )
    d.close()
    await fs.appendFile(segFile(dir, row.segment), Buffer.from('HBP1 torn record'))
    store = await open(dir)
    await intact(store, a.id, kept)
    await intact(store, b.id, lost)
    const seg = db(dir)
    assert.deepEqual(
      { ...seg.prepare('SELECT state, "end" FROM segments WHERE id = ?').get(row.segment) },
      { state: 'sealed', end: row.offset + HEADER_BYTES + lost.length },
    )
    seg.close()
    const c = bytesOf('after recovery')
    const { id } = await put(store, c)
    await intact(store, id, c)
    assert.deepEqual((await store.verify()).problems, [])
    await store.close()
  })

  it('adopts a segment file whose index row was lost, and forgets a dead row without a file', async () => {
    const dir = await tmpDir()
    let store = await open(dir)
    const bytes = bytesOf('adopt me')
    const { id } = await put(store, bytes)
    await store.close()
    const d = db(dir)
    const { segment } = rowOf(d, id)
    d.prepare('DELETE FROM blobs').run()
    d.prepare('DELETE FROM segments').run()
    d.prepare("INSERT INTO segments (id, owner, state) VALUES (900, ?, 'active')").run(DEAD)
    d.close()
    store = await open(dir)
    await intact(store, id, bytes)
    const e = db(dir)
    assert.deepEqual(
      e
        .prepare('SELECT id, owner, state FROM segments ORDER BY id')
        .all()
        .map((r) => ({ ...r })),
      [{ id: segment, owner: 'adopted', state: 'sealed' }],
    )
    e.close()
    await store.close()
  })

  it('finishes a retirement a crash interrupted: a dead row loses its file', async () => {
    const dir = await tmpDir()
    let store = await open(dir)
    const { id } = await put(store, bytesOf('doomed'))
    await store.close()
    const d = db(dir)
    const { segment } = rowOf(d, id)
    d.prepare('DELETE FROM blobs').run()
    d.prepare("UPDATE segments SET state = 'dead'").run()
    d.close()
    store = await open(dir)
    assert.deepEqual(await segmentFiles(dir), [])
    assert.equal(await store.has(id), false)
    assert.equal(segment > 0, true)
    await store.close()
  })

  it('skips a segment id whose file already exists', async () => {
    const dir = await tmpDir()
    const store = await open(dir)
    await fs.writeFile(segFile(dir, 1), '')
    const bytes = bytesOf('next id')
    const { id } = await put(store, bytes)
    await intact(store, id, bytes)
    const d = db(dir)
    assert.equal(rowOf(d, id).segment, 2)
    d.close()
    // The stray file is adopted by the next sweep and, holding nothing, retired.
    await store.sweep(() => true, { graceMs: 0 })
    await store.compact()
    assert.deepEqual(await segmentFiles(dir), ['0000000002.seg'])
    await store.close()
  })

  it('writes a batch again when a recovery sealed the segment under a live writer', async () => {
    const dir = await tmpDir()
    const a = await open(dir)
    const first = await put(a, bytesOf('first'))
    const d = db(dir)
    d.prepare('UPDATE segments SET owner = ?').run(DEAD)
    d.close()
    const b = await open(dir)
    const bytes = bytesOf('second')
    const second = await put(a, bytes)
    assert.equal(second.created, true)
    await intact(b, second.id, bytes)
    const e = db(dir)
    assert.notEqual(rowOf(e, second.id).segment, rowOf(e, first.id).segment)
    e.close()
    await a.close()
    await b.close()
  })

  it('compacts sparse segments, retires empty ones, and keeps a stream opened before compaction readable', async () => {
    const dir = await tmpDir()
    const store = await open(dir, { segmentBytes: 4096 })
    const blobs: { id: BlobId; bytes: Buffer }[] = []
    for (let i = 0; i < 60; i++) {
      const bytes = bytesOf(`compact ${i}`, 400)
      blobs.push({ id: (await put(store, bytes)).id, bytes })
    }
    const keep = new Set(blobs.filter((_, i) => i % 5 === 0).map((b) => b.id))
    const before = (await segmentFiles(dir)).length
    const reading = blobs.find((b) => keep.has(b.id)) as { id: BlobId; bytes: Buffer }
    const stream = await store.get(reading.id)
    await afterWrites()
    const swept = await store.sweep((id) => keep.has(id), { graceMs: 0 })
    assert.equal(swept.removed, 48)
    await store.compact()
    assert.ok((await segmentFiles(dir)).length < before / 2, `${before} → ${(await segmentFiles(dir)).length}`)
    assert.ok((await readAll(stream)).equals(reading.bytes))
    for (const b of blobs) {
      if (keep.has(b.id)) await intact(store, b.id, b.bytes)
      else assert.equal(await store.has(b.id), false)
    }
    const report = await store.verify()
    assert.deepEqual(report.problems, [])
    assert.equal(report.blobs, 12)
    // Moves fill and seal new segments; another pass may tidy those, and leaves everything readable.
    await store.compact()
    for (const id of keep) assert.equal(await store.has(id), true)
    assert.deepEqual((await store.verify()).problems, [])
    await store.close()
  })

  it('verify reports damage; repair repoints to an intact copy and drops what has none', async () => {
    const dir = await tmpDir()
    let store = await open(dir)
    const dup = bytesOf('has a copy')
    const solo = bytesOf('only copy')
    const a = await put(store, dup)
    const b = await put(store, solo)
    await store.close()
    const d = db(dir)
    const seg = rowOf(d, a.id).segment
    const rowB = rowOf(d, b.id)
    d.close()
    await fs.copyFile(segFile(dir, seg), segFile(dir, 77))
    store = await open(dir)
    assert.deepEqual((await store.verify()).problems, [])
    const fh = await fs.open(segFile(dir, seg), 'r+')
    const rowA = rowOf(db(dir), a.id)
    await fh.write(Buffer.from('X'), 0, 1, rowA.offset + HEADER_BYTES + 3)
    await fh.write(Buffer.from('X'), 0, 1, rowB.offset + 4)
    await fh.close()
    const damaged = await store.verify()
    assert.deepEqual(
      damaged.problems.map((p) => p.code),
      ['blob-corrupt', 'blob-unreadable'],
    )
    await assert.rejects(store.get(b.id), (e) => e instanceof StoreError && e.code === 'BLOB_IO')
    const repaired = await store.repair()
    assert.equal(repaired.repointed, 2)
    assert.deepEqual(repaired.dropped, [])
    assert.deepEqual(repaired.after.problems, [])
    await intact(store, a.id, dup)
    await intact(store, b.id, solo)
    const moved = rowOf(db(dir), b.id)
    assert.equal(moved.segment, 77)
    const fh2 = await fs.open(segFile(dir, 77), 'r+')
    await fh2.write(Buffer.from('Y'), 0, 1, moved.offset + HEADER_BYTES + 1)
    await fh2.close()
    const lost = await store.repair()
    assert.deepEqual(lost.dropped, [b.id])
    assert.deepEqual(
      lost.after.problems.map((p) => p.code),
      ['blob-lost'],
    )
    assert.equal(await store.has(b.id), false)
    await store.close()
  })

  it('a read of a record its segment cuts short fails with BLOB_IO instead of returning fewer bytes', async () => {
    const dir = await tmpDir()
    const store = await open(dir, { segmentBytes: 1 })
    const small = await put(store, bytesOf('small', 200))
    const large = await put(store, bytesOf('large', 100 * 1024))
    const d = db(dir)
    for (const id of [small.id, large.id]) {
      const row = rowOf(d, id)
      await fs.truncate(segFile(dir, row.segment), row.offset + HEADER_BYTES + Math.floor(row.length / 2))
    }
    d.close()
    const short = (e: unknown) => e instanceof StoreError && e.code === 'BLOB_IO'
    await assert.rejects(async () => readAll(await store.get(small.id)), short)
    await assert.rejects(async () => readAll(await store.get(small.id, { start: 10, end: 190 })), short)
    await assert.rejects(async () => readAll(await store.get(large.id)), short)
    assert.equal((await readAll(await store.get(small.id, { start: 10, end: 20 }))).length, 10)
    await store.close()
  })

  it('a large read that fails on its header read closes the handle it opened', async () => {
    const dir = await tmpDir()
    let store = await open(dir)
    const big = await put(store, bytesOf('big', 100 * 1024))
    await store.close()
    const d = db(dir)
    const seg = segFile(dir, rowOf(d, big.id).segment)
    d.close()
    await fs.rm(seg)
    await fs.mkdir(seg)
    store = await open(dir)
    const fds = async () => (await fs.readdir('/dev/fd')).length
    const before = await fds()
    for (let i = 0; i < 20; i++)
      await assert.rejects(store.get(big.id), (e) => e instanceof StoreError && e.code === 'BLOB_IO')
    assert.ok((await fds()) - before < 5, `${(await fds()) - before} descriptors left open by 20 failed reads`)
    await store.close()
  })

  it('verify reports a missing, a short and an unindexed segment file', async () => {
    const dir = await tmpDir()
    let store = await open(dir, { segmentBytes: 1 })
    const x = await put(store, bytesOf('x'))
    const y = await put(store, bytesOf('y'))
    await store.close()
    const d = db(dir)
    const sx = rowOf(d, x.id).segment
    const sy = rowOf(d, y.id).segment
    d.close()
    await fs.rm(segFile(dir, sx))
    await fs.truncate(segFile(dir, sy), 10)
    store = await open(dir)
    await fs.writeFile(segFile(dir, 500), '')
    await assert.rejects(store.get(x.id), (e) => e instanceof StoreError && e.code === 'BLOB_IO')
    const report = await store.verify()
    assert.deepEqual(report.problems.map((p) => [p.code, p.blob ?? null, p.segment ?? null]).sort(), [
      ['blob-unreadable', y.id, sy],
      ['segment-missing', null, sx],
      ['segment-short', null, sy],
      ['segment-unindexed', null, 500],
    ])
    const repaired = await store.repair()
    assert.deepEqual(new Set(repaired.dropped), new Set([x.id, y.id]))
    assert.deepEqual(repaired.after.problems.map((p) => p.code).sort(), ['blob-lost', 'blob-lost', 'segment-short'])
    assert.deepEqual(
      new Set(repaired.after.problems.flatMap((p) => (p.code === 'blob-lost' ? [p.blob] : []))),
      new Set([x.id, y.id]),
    )
    await store.close()
  })

  it('leaves an active segment alone while its owner process lives (or cannot be signalled)', async () => {
    const dir = await tmpDir()
    let store = await open(dir)
    await put(store, bytesOf('owned'))
    await store.close()
    const boot = Date.now() - os.uptime() * 1000
    const { spawnSync } = await import('node:child_process')
    const gone = spawnSync(process.execPath, ['-e', '0']).pid as number
    for (const [owner, state] of [
      [`${process.ppid}:${boot}:parent`, 'active'],
      [`1:${boot}:launchd`, 'active'],
      [`${gone}:${boot}:exited`, 'sealed'],
    ] as const) {
      const d = db(dir)
      d.prepare("UPDATE segments SET owner = ?, state = 'active'").run(owner)
      d.close()
      store = await open(dir)
      await store.close()
      const e = db(dir)
      assert.equal((e.prepare('SELECT state FROM segments').get() as { state: string }).state, state, owner)
      e.close()
    }
  })

  it('recovery does not index a compaction copy whose move never committed', async () => {
    const dir = await tmpDir()
    let store = await open(dir, { segmentBytes: 1000 })
    const kept = await put(store, bytesOf('kept', 100))
    const before = rowOf(db(dir), kept.id)
    const dropped = await put(store, bytesOf('dropped', 1000))
    await afterWrites()
    await store.sweep((id) => id !== dropped.id, { graceMs: 0 })
    await store.compact()
    const moved = rowOf(db(dir), kept.id)
    assert.notEqual(moved.segment, before.segment)
    await store.close()
    // As if the move's commit was lost and the blob deleted since: the copy sits past the segment's end.
    const d = db(dir)
    d.prepare('DELETE FROM blobs WHERE id = ?').run(Buffer.from(kept.id, 'hex'))
    d.prepare('UPDATE segments SET state = ?, owner = ?, "end" = ? WHERE id = ?').run(
      'active',
      DEAD,
      moved.offset,
      moved.segment,
    )
    d.close()
    store = await open(dir)
    assert.equal(await store.has(kept.id), false)
    await store.close()
  })

  it('compaction leaves a segment with a damaged record in place', async () => {
    const dir = await tmpDir()
    const store = await open(dir, { segmentBytes: 1500 })
    const blobs = [] as { id: BlobId; bytes: Buffer }[]
    for (let i = 0; i < 8; i++) {
      const bytes = bytesOf(`damaged ${i}`, 300)
      blobs.push({ id: (await put(store, bytes)).id, bytes })
    }
    const [bad, good] = blobs as [{ id: BlobId; bytes: Buffer }, { id: BlobId; bytes: Buffer }]
    const d = db(dir)
    const row = rowOf(d, bad.id)
    d.close()
    const fh = await fs.open(segFile(dir, row.segment), 'r+')
    await fh.write(Buffer.from('Z'), 0, 1, row.offset + HEADER_BYTES + 2)
    await fh.close()
    const keep = new Set([bad.id, good.id])
    await afterWrites()
    await store.sweep((id) => keep.has(id), { graceMs: 0 })
    await store.compact()
    assert.ok((await segmentFiles(dir)).includes(path.basename(segFile(dir, row.segment))))
    assert.deepEqual(
      (await store.verify()).problems.map((p) => p.code),
      ['blob-corrupt'],
    )
    await intact(store, good.id, good.bytes)
    await store.close()
  })

  it("sweep removes stale spool files but not an open writer's", async () => {
    const dir = await tmpDir()
    const store = await open(dir, { spoolBytes: 10 })
    const stale = path.join(dir, 'tmp', 'crashed.spool')
    await fs.writeFile(stale, 'x')
    await fs.utimes(stale, new Date(0), new Date(0))
    const boot = Date.now() - os.uptime() * 1000
    const { spawnSync } = await import('node:child_process')
    const gone = spawnSync(process.execPath, ['-e', '0']).pid as number
    const others = `${process.ppid}.${boot}.0123-abcd.spool`
    await fs.writeFile(path.join(dir, 'tmp', others), 'x')
    await fs.writeFile(path.join(dir, 'tmp', `${gone}.${boot}.dead-beef.spool`), 'x')
    await fs.writeFile(path.join(dir, 'tmp', `${process.pid}.${boot}.0000-aaaa.spool`), 'x')
    const w = store.writer()
    await w.write(bytesOf('spooled'))
    const open1 = `${(await fs.readdir(path.join(dir, 'tmp'))).find((n) => n.startsWith(`${process.pid}.`) && !n.includes('0000-aaaa'))}`
    await fs.utimes(path.join(dir, 'tmp', open1), new Date(0), new Date(0))
    await store.sweep(() => true, { graceMs: 1000 })
    assert.deepEqual((await fs.readdir(path.join(dir, 'tmp'))).sort(), [open1, others].sort())
    await w.abort()
    await fs.rm(path.join(dir, 'tmp'), { recursive: true })
    const w2 = store.writer()
    await assert.rejects(w2.write(bytesOf('no tmp')), (e) => e instanceof StoreError && e.code === 'BLOB_IO')
    await fs.mkdir(path.join(dir, 'tmp'))
    await store.close()
  })

  it('reads store.ini [pack] with defaults', async () => {
    const { schema } = await import('@haraka/config/schema')
    const { packConfigShape, packOptions } = await import('../../src/blob-pack/index.ts')
    const r = schema(packConfigShape)['~standard'].validate({}) as {
      value: import('../../src/blob-pack/index.ts').PackConfig
    }
    assert.deepEqual(packOptions(r.value, '/var/haraka'), {
      dir: '/var/haraka/blobs-pack',
      segmentBytes: 64 * 2 ** 20,
      spoolBytes: 2 ** 20,
      batchBytes: 16 * 2 ** 20,
      compactBelow: 0.5,
    })
  })

  it('close during a background compaction stops it; the next open finishes the job', async () => {
    const dir = await tmpDir()
    let store = await open(dir, { segmentBytes: 2048 })
    const ids: BlobId[] = []
    for (let i = 0; i < 40; i++) ids.push((await put(store, bytesOf(`bg ${i}`, 400))).id)
    const keep = new Set(ids.filter((_, i) => i % 4 === 0))
    await afterWrites()
    await store.sweep((id) => keep.has(id), { graceMs: 0 })
    const compacting = store.compact()
    await store.close()
    await assert.rejects(compacting, (e) => e instanceof StoreError && e.code === 'BLOB_IO')
    store = await open(dir, { segmentBytes: 2048 })
    await store.compact()
    for (const id of keep) assert.equal(await store.has(id), true)
    assert.deepEqual((await store.verify()).problems, [])
    const d = db(dir)
    d.prepare("INSERT INTO segments (id, owner, state) VALUES (9999, 'x', 'sealed')").run()
    d.close()
    await store.compact()
    const e = db(dir)
    assert.equal(e.prepare('SELECT 1 FROM segments WHERE id = 9999').get(), undefined)
    e.close()
    await store.close()
  })

  it('honours signals on every call', async () => {
    const dir = await tmpDir()
    const store = await open(dir)
    const live = new AbortController().signal
    const aborted = AbortSignal.abort(new Error('stop'))
    const w = store.writer(live)
    await w.write(bytesOf('signalled'))
    const { id } = await w.commit(live)
    assert.equal(await store.has(id, live), true)
    assert.ok(((await store.size(id, live)) ?? 0) > 0)
    assert.ok((await readAll(await store.get(id, { start: 0, end: 4 }, live))).length === 4)
    for await (const page of store.list(live)) assert.ok(page.length)
    assert.deepEqual(await store.sweep(() => true, { graceMs: 0 }, live), { removed: 0, bytes: 0 })
    assert.deepEqual((await store.verify(live)).problems, [])
    await store.compact(live)
    for (const call of [
      () => store.has(id, aborted),
      () => store.size(id, aborted),
      () => store.delete(id, aborted),
      () => store.verify(aborted),
      () => store.compact(aborted),
      () => store.repair(aborted),
    ])
      await assert.rejects(call(), /stop/)
    await assert.rejects(store.get('not-hex' as BlobId), (e) => e instanceof StoreError && e.code === 'BLOB_NOT_FOUND')
    assert.equal(await store.size('not-hex' as BlobId), null)
    await store.close()
  })

  it('one of two instances committing the same bytes at once reports it as not created', async () => {
    const dir = await tmpDir()
    const a = await open(dir)
    const b = await open(dir)
    const bytes = bytesOf('twice')
    const results = await Promise.all([put(a, bytes), put(b, bytes)])
    assert.deepEqual(results.map((r) => r.created).sort(), [false, true])
    await intact(a, results[0]?.id as BlobId, bytes)
    await a.close()
    await b.close()
  })

  it('a spool that shrank under its writer fails the commit with BLOB_IO', async () => {
    const dir = await tmpDir()
    const store = await open(dir, { spoolBytes: 10 })
    const w = store.writer()
    await w.write(bytesOf('shrinks', 2000))
    const [spool] = await fs.readdir(path.join(dir, 'tmp'))
    await fs.truncate(path.join(dir, 'tmp', spool as string), 5)
    await assert.rejects(w.commit(), (e) => e instanceof StoreError && e.code === 'BLOB_IO')
    const bytes = bytesOf('afterwards')
    await intact(store, (await put(store, bytes)).id, bytes)
    await store.close()
  })

  it('recovery stops at a damaged record in a dead tail; stray names in segments/ are ignored', async () => {
    const dir = await tmpDir()
    let store = await open(dir)
    const { id } = await put(store, bytesOf('damaged tail'))
    await store.close()
    const d = db(dir)
    const row = rowOf(d, id)
    d.prepare('DELETE FROM blobs').run()
    d.prepare('UPDATE segments SET state = ?, owner = ?, "end" = 0').run('active', DEAD)
    d.close()
    const fh = await fs.open(segFile(dir, row.segment), 'r+')
    await fh.write(Buffer.from('Q'), 0, 1, row.offset + HEADER_BYTES + 1)
    await fh.close()
    await fs.writeFile(path.join(dir, 'segments', '.DS_Store'), '')
    store = await open(dir)
    assert.equal(await store.has(id), false)
    const e = db(dir)
    e.prepare("INSERT INTO segments (id, owner, state) VALUES (99, 'x', 'dead')").run()
    e.close()
    assert.deepEqual((await store.verify()).problems, [])
    await store.close()
  })

  it('catalog: a failed transaction rolls back; stale recoveries and busy retirements refuse', async () => {
    const { Catalog } = await import('../../src/blob-pack/catalog.ts')
    const c = new Catalog(path.join(await tmpDir(), 'index.sqlite'))
    const seg = c.newSegment('1:0:x')
    assert.throws(() =>
      c.recover(
        seg,
        { end: 0 },
        10,
        [{ id: Buffer.alloc(32), offset: (2n ** 70n) as unknown as number, length: 1 }],
        0,
      ),
    )
    assert.equal(c.segment(seg)?.state, 'active')
    assert.equal(c.recover(seg, { end: 5 }, 10, [], 0), false)
    assert.equal(c.recover(seg, null, 10, [], 0), false)
    assert.ok(c.commitBatch(seg, 0, 10, false, [{ kind: 'new', id: Buffer.alloc(32, 1), offset: 0, length: 1 }], 0))
    assert.equal(c.retire(seg), false)
    c.close()
  })

  it('catalog: a retirement restores the synchronous mode the catalog was opened with', async () => {
    const mode = (c: Catalog) => (c.db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
    for (const [fsync, expected] of [
      [false, 0],
      [true, 1],
    ] as const) {
      const c = new Catalog(path.join(await tmpDir(), 'index.sqlite'), { fsync })
      const seg = c.newSegment('1:0:x')
      c.seal(seg)
      assert.equal(c.retire(seg), true)
      assert.equal(mode(c), expected)
      c.close()
    }
  })

  it("catalog: a batch waits for another process's write lock without blocking the event loop", async () => {
    const dir = await tmpDir()
    const c = new Catalog(path.join(dir, 'index.sqlite'))
    const seg = c.newSegment('1:0:x')
    const holder = db(dir)
    holder.exec('BEGIN IMMEDIATE')
    let settled = false
    const done = c
      .commitBatchUnblocked(seg, 0, 10, false, [{ kind: 'new', id: Buffer.alloc(32, 2), offset: 0, length: 1 }], 0)
      .finally(() => {
        settled = true
      })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(settled, false)
    holder.exec('ROLLBACK')
    holder.close()
    assert.deepEqual(await done, [true])
    assert.equal(c.segment(seg)?.end, 10)
    c.close()
  })

  it('with a checkpoint seam, asks it to checkpoint the catalog instead of checkpointing inside a commit', async () => {
    const dir = await tmpDir()
    const asked: string[] = []
    const store = await open(dir, {
      sync: async () => undefined,
      checkpoint: async (file) => {
        asked.push(file)
        const d = new DatabaseSync(file)
        d.exec('PRAGMA wal_checkpoint(PASSIVE)')
        d.close()
      },
    })
    for (let i = 0; i < 300; i++) await put(store, bytesOf(`cp ${i}`, 10))
    await store.close()
    assert.deepEqual(asked, [path.join(dir, 'index.sqlite')])
  })

  for (const fsync of [true, false]) {
    it(`fsync ${fsync}: ${fsync ? 'syncs each batch and keeps the catalog at NORMAL' : 'syncs no batch; the catalog runs synchronous OFF'}`, async () => {
      const dir = await tmpDir()
      const synced: string[] = []
      const store = await open(dir, {
        fsync,
        sync: async (file) => void synced.push(file),
      })
      await put(store, bytesOf('one'))
      await store.close()
      assert.equal(synced.length, fsync ? 1 : 0)
      const c = new Catalog(path.join(dir, 'index.sqlite'), { fsync })
      assert.equal((c.db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous, fsync ? 1 : 0)
      c.close()
    })
  }

  it('a header whose length is past 2^53 is unreadable', async () => {
    const { decodeHeader, encodeHeader } = await import('../../src/blob-pack/record.ts')
    const { crc32 } = await import('node:zlib')
    const h = encodeHeader(Buffer.alloc(32), 1)
    h.writeBigUInt64LE(2n ** 60n, 8)
    h.writeUInt32LE(crc32(h.subarray(0, 48)), 48)
    assert.equal(decodeHeader(h), null)
  })

  it('verifies, repairs and rebuilds from the command line', async () => {
    const { packCli } = await import('../../src/blob-pack/cli.ts')
    const dir = await tmpDir()
    const store = await open(dir)
    const bytes = bytesOf('cli')
    const { id } = await put(store, bytes)
    await store.delete((await put(store, bytesOf('deleted'))).id)
    await store.close()
    assert.equal((await packCli([])).code, 2)
    assert.equal((await packCli(['nope', dir])).code, 2)
    const verified = await packCli(['verify', dir])
    assert.equal(verified.code, 0)
    assert.match(verified.output, /^blobs 1, /)
    assert.equal((await packCli(['repair', dir])).code, 0)
    assert.match((await packCli(['rebuild', dir])).output, /index rebuilt/)
    const after = await open(dir)
    await intact(after, id, bytes)
    assert.equal((await listAll(after)).length, 2, 'a deleted, uncompacted blob comes back')
    await after.close()
    await fs.truncate(segFile(dir, 1), 60)
    const broken = await packCli(['verify', dir])
    assert.equal(broken.code, 1)
    assert.match(broken.output, /segment-short/)
    const { spawnSync } = await import('node:child_process')
    const run = spawnSync(process.execPath, [
      path.join(import.meta.dirname, '..', '..', 'src', 'blob-pack', 'cli.ts'),
      'verify',
      dir,
    ])
    assert.equal(run.status, 1)
    assert.match(run.stdout.toString(), /segment-short/)
  })
})

describe('blob-pack sync seam', () => {
  it('a commit resolves only after `sync` made its segment durable, and fails when the sync fails', async () => {
    const dir = await tmpDir()
    const synced: string[] = []
    let fail = false
    const store = await open(dir, {
      sync: async (file) => {
        if (fail) throw new Error('sync failed')
        synced.push(file)
      },
    })
    const bytes = bytesOf('seam')
    const { id } = await put(store, bytes)
    await intact(store, id, bytes)
    assert.deepEqual(synced, [segFile(dir, 1)])
    fail = true
    const lost = bytesOf('seam lost')
    await assert.rejects(put(store, lost), (err: unknown) => err instanceof StoreError && err.code === 'BLOB_IO')
    fail = false
    const again = await put(store, lost)
    await intact(store, again.id, lost)
    await store.close()
  })

  it('bounds cached read handles across many segments, reads large blobs and closes cleanly', async () => {
    const dir = await tmpDir()
    const store = await open(dir, { segmentBytes: 128, fsync: false })
    const ids: { id: BlobId; bytes: Buffer }[] = []
    for (let i = 0; i < 20; i++) {
      const bytes = Buffer.alloc(160, i + 1)
      const { id } = await put(store, bytes)
      ids.push({ id, bytes })
    }
    // Concurrent reads of the same segment + eviction past the 16-handle LRU limit
    await Promise.all(ids.flatMap(({ id, bytes }) => [intact(store, id, bytes), intact(store, id, bytes)]))
    // Large blob (> 64 KiB) takes the streaming path
    const big = Buffer.alloc(80 * 1024, 0x5a)
    const { id: bigId } = await put(store, big)
    await intact(store, bigId, big)
    // Corrupt header on a large blob rejects cleanly without leaking its handle
    await fs.writeFile(segFile(dir, 21), Buffer.alloc(4))
    await assert.rejects(store.get(bigId), (err: unknown) => err instanceof StoreError && err.code === 'BLOB_IO')
    await store.close()
  })
})
