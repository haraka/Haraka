import { createHash, randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import v8 from 'node:v8'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import type { BlobId } from 'haraka/core'
import { waitFor } from '@haraka/testing'
import { type BlobStore, StoreError } from 'haraka-suite/store'

export interface BlobStoreUnderTest {
  readonly store: BlobStore
  destroy(): Promise<void>
  /** How coarse the store's blob age is (S3 LastModified: 1000); the sweep test waits accordingly. Default 0. */
  readonly ageResolutionMs?: number
}

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

export async function putChunks(store: BlobStore, chunks: readonly Uint8Array[]) {
  const writer = store.writer()
  for (const chunk of chunks) await writer.write(chunk)
  return writer.commit()
}

export async function listAll(store: BlobStore): Promise<BlobId[]> {
  const ids: BlobId[] = []
  for await (const page of store.list()) ids.push(...page)
  return ids
}

const isStoreError = (code: string) => (err: unknown) => err instanceof StoreError && err.code === code

const split = (bytes: Uint8Array, size: number): Uint8Array[] => {
  const chunks: Uint8Array[] = []
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size))
  return chunks
}

/**
 * The tests every BlobStore must pass unchanged (08 §6.1). `create` runs once per suite; the store may hold blobs
 * from earlier tests, so every assertion is about the ids a test wrote itself.
 */
export function blobStoreConformance(name: string, create: () => Promise<BlobStoreUnderTest>): void {
  describe(`BlobStore conformance: ${name}`, () => {
    let sut: BlobStoreUnderTest
    let store: BlobStore
    before(async () => {
      sut = await create()
      store = sut.store
    })
    after(async () => {
      await store.close()
      await sut.destroy()
    })

    const binary = Uint8Array.from({ length: 1024 }, (_, i) => (i * 7) % 256)
    const cases: [string, Uint8Array[]][] = [
      ['empty', []],
      ['one empty chunk', [new Uint8Array(0)]],
      ['1 byte', [Uint8Array.of(0x41)]],
      ['multi-chunk', [Buffer.from('From: a\r\n'), Buffer.from('\r\n'), Buffer.from('body\r\n.\r\n')]],
      ['binary, every byte value', split(binary, 100)],
      ['5 MB', split(randomBytes(5 * 2 ** 20), 64 * 1024)],
    ]
    for (const [label, chunks] of cases) {
      it(`round-trips byte for byte: ${label}`, async () => {
        const bytes = Buffer.concat(chunks)
        const result = await putChunks(store, chunks)
        assert.equal(result.id, sha256(bytes))
        assert.match(result.id, /^[0-9a-f]{64}$/)
        assert.equal(result.size, bytes.length)
        assert.ok((await readAll(await store.get(result.id))).equals(bytes))
        assert.equal(await store.has(result.id), true)
        assert.equal(await store.size(result.id), bytes.length)
      })
    }

    it('reads half-open ranges [start, end), empty ones and ranges past the end', async () => {
      const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i % 251)
      const { id } = await putChunks(store, [bytes])
      const ranges: [number, number][] = [
        [0, 10],
        [10, 20],
        [995, 1000],
        [0, 1000],
        [500, 500],
        [0, 0],
        [990, 5000],
        [1000, 1000],
        [2000, 3000],
      ]
      for (const [start, end] of ranges) {
        const got = await readAll(await store.get(id, { start, end }))
        assert.ok(got.equals(bytes.subarray(start, end)), `[${start}, ${end})`)
      }
    })

    it('a stream from get keeps its bytes through a garbage collection before the first read', async () => {
      v8.setFlagsFromString('--expose-gc')
      const gc = vm.runInNewContext('gc') as () => void
      const bytes = Buffer.from(`collected ${Math.random()}`)
      const { id } = await putChunks(store, [bytes])
      const whole = await store.get(id)
      const part = await store.get(id, { start: 1, end: 5 })
      await new Promise((r) => setTimeout(r, 20))
      gc()
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(String(await readAll(whole)), String(bytes))
      assert.equal(String(await readAll(part)), String(bytes.subarray(1, 5)))
    })

    it('stores identical bytes once', async () => {
      const bytes = Buffer.from(`single instance ${Math.random()}`)
      const first = await putChunks(store, [bytes])
      const second = await putChunks(store, split(bytes, 3))
      assert.equal(first.created, true)
      assert.deepEqual(second, { id: first.id, size: bytes.length, created: false })
      assert.equal(await store.size(first.id), bytes.length)
      assert.equal((await listAll(store)).filter((id) => id === first.id).length, 1)
    })

    it('abort leaves nothing behind', async () => {
      const bytes = Buffer.from(`aborted ${Math.random()}`)
      const before = await listAll(store)
      const writer = store.writer()
      await writer.write(bytes)
      await writer.abort()
      await writer.abort()
      assert.equal(await store.has(sha256(bytes) as BlobId), false)
      assert.deepEqual((await listAll(store)).sort(), before.sort())
    })

    it('rejects use of a finished writer with BLOB_IO', async () => {
      const committed = store.writer()
      await committed.write(Buffer.from(`finished ${Math.random()}`))
      const { id } = await committed.commit()
      await assert.rejects(committed.write(Uint8Array.of(1)), isStoreError('BLOB_IO'))
      await assert.rejects(committed.commit(), isStoreError('BLOB_IO'))
      await committed.abort()
      assert.equal(await store.has(id), true, 'abort after commit keeps the blob')
      const aborted = store.writer()
      await aborted.abort()
      await assert.rejects(aborted.write(Uint8Array.of(1)), isStoreError('BLOB_IO'))
      await assert.rejects(aborted.commit(), isStoreError('BLOB_IO'))
    })

    it('reports a missing id: get rejects BLOB_NOT_FOUND, has false, size null, delete resolves', async () => {
      const id = sha256(Buffer.from(`never written ${Math.random()}`)) as BlobId
      await assert.rejects(store.get(id), isStoreError('BLOB_NOT_FOUND'))
      await assert.rejects(store.get(id, { start: 0, end: 0 }), isStoreError('BLOB_NOT_FOUND'))
      assert.equal(await store.has(id), false)
      assert.equal(await store.size(id), null)
      await store.delete(id)
    })

    it('deletes', async () => {
      const { id } = await putChunks(store, [Buffer.from(`delete me ${Math.random()}`)])
      await store.delete(id)
      assert.equal(await store.has(id), false)
      assert.equal(await store.size(id), null)
      await assert.rejects(store.get(id), isStoreError('BLOB_NOT_FOUND'))
      assert.equal((await listAll(store)).includes(id), false)
    })

    it('lists every stored id exactly once, in non-empty pages', async () => {
      const written = new Set<BlobId>()
      for (let i = 0; i < 40; i++) written.add((await putChunks(store, [Buffer.from(`list ${i} ${Math.random()}`)])).id)
      const seen: BlobId[] = []
      for await (const page of store.list()) {
        assert.ok(page.length > 0)
        seen.push(...page)
      }
      assert.equal(new Set(seen).size, seen.length, 'no id twice')
      for (const id of written) assert.ok(seen.includes(id), `${id} listed`)
      for (const id of seen) assert.equal(await store.has(id), true)
    })

    it('sweeps unreferenced blobs older than the grace period; a re-commit makes a blob young again', async () => {
      // Each sweep's grace period puts its cutoff at `cutoff`, between the two batches of writes, however long they
      // took. The margin covers the age resolution and a file-system clock that lags Date.now().
      const margin = (sut.ageResolutionMs ?? 0) + 100
      const tag = Math.random()
      const old = await putChunks(store, [Buffer.from(`old ${tag}`)])
      const kept = await putChunks(store, [Buffer.from(`referenced ${tag}`)])
      const recommitted = await putChunks(store, [Buffer.from(`recommitted ${tag}`)])
      const cutoff = Date.now() + margin
      await waitFor(() => Date.now() > cutoff + margin, 'the clock to pass the cutoff')
      assert.equal((await putChunks(store, [Buffer.from(`recommitted ${tag}`)])).created, false)
      const young = await putChunks(store, [Buffer.from(`young ${tag}`)])
      const candidates = new Set([old.id, kept.id, recommitted.id, young.id])
      const referenced = (id: BlobId) => !candidates.has(id) || id === kept.id
      const sweep = () => store.sweep(referenced, { graceMs: Date.now() - cutoff })
      assert.deepEqual(await sweep(), { removed: 1, bytes: old.size })
      assert.equal(await store.has(old.id), false)
      for (const r of [kept, recommitted, young]) assert.equal(await store.has(r.id), true)
      assert.deepEqual(await sweep(), { removed: 0, bytes: 0 })
    })

    it('rejects with the reason of an aborted signal and stores nothing', async () => {
      const reason = new Error('cancelled')
      const signal = AbortSignal.abort(reason)
      const bytes = Buffer.from(`cancelled ${Math.random()}`)
      const writer = store.writer()
      await writer.write(bytes)
      await assert.rejects(writer.commit(signal), (err) => err === reason)
      await writer.abort()
      assert.equal(await store.has(sha256(bytes) as BlobId), false)
      const { id } = await putChunks(store, [Buffer.from(`present ${Math.random()}`)])
      await assert.rejects(store.get(id, undefined, signal), (err) => err === reason)
      await assert.rejects(
        (async () => {
          for await (const _ of store.list(signal));
        })(),
        (err) => err === reason,
      )
      await assert.rejects(
        store.sweep(() => true, { graceMs: 0 }, signal),
        (err) => err === reason,
      )
    })
  })
}
