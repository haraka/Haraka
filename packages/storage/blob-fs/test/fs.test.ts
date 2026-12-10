import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { BlobId } from '@haraka/core'
import { StoreError } from '@haraka/core/blob'
import { putChunks, readAll } from '../../../../conformance/store/blob-kit.ts'
import { createFsBlobStore } from '../src/index.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const tmpDir = () => fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blob-fs-'))
const isCode = (code: string) => (err: unknown) => err instanceof StoreError && err.code === code
const old = new Date(Date.now() - 86_400_000)
const all = () => false

/** a second string whose sha256 shares the first 2 hex digits with `s` (same shard directory) */
function sameShard(s: string, n = 0): string {
  const prefix = sha(s).slice(0, 2)
  for (let i = n; ; i++) if (sha(`${s}${i}`).startsWith(prefix)) return `${s}${i}`
}

/** `count` strings whose sha256 all share the shard of `s` */
function shardMates(s: string, count: number): string[] {
  const mates: string[] = []
  for (let i = 0; mates.length < count; i++) {
    const mate = sameShard(s, i)
    mates.push(mate)
    i = Number(mate.slice(s.length))
  }
  return mates
}

describe('blob-fs layout and durability', () => {
  for (const fsync of [true, false]) {
    it(`fsync ${fsync}: a new blob is ${fsync ? '' : 'not '}fsynced, nor its directory`, async () => {
      const dir = await tmpDir()
      const probe = await fs.open(path.join(dir, 'probe'), 'w')
      const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
      await probe.close()
      const real = proto.sync
      let syncs = 0
      proto.sync = function (this: unknown) {
        syncs++
        return real.call(this)
      }
      try {
        const store = await createFsBlobStore({ dir, fsync })
        await putChunks(store, [Buffer.from(`fsync ${fsync}`)])
        assert.equal(syncs > 0, fsync)
      } finally {
        proto.sync = real
        await fs.rm(dir, { recursive: true, force: true })
      }
    })
  }

  it('stores <dir>/<ab>/<sha256> and keeps tmp empty', async () => {
    const dir = await tmpDir()
    const store = await createFsBlobStore({ dir })
    const { id } = await putChunks(store, [Buffer.from('hello')])
    assert.equal(await fs.readFile(path.join(dir, id.slice(0, 2), id), 'utf8'), 'hello')
    assert.deepEqual(await fs.readdir(path.join(dir, 'tmp')), [])
    const second = sameShard('hello')
    assert.equal((await putChunks(store, [Buffer.from(second)])).created, true)
    assert.equal(store.dir, dir)
    await store.close()
  })

  it('refreshes the mtime of bytes already stored', async () => {
    const dir = await tmpDir()
    const store = await createFsBlobStore({ dir })
    const { id } = await putChunks(store, [Buffer.from('again')])
    const file = path.join(dir, id.slice(0, 2), id)
    await fs.utimes(file, old, old)
    assert.equal((await putChunks(store, [Buffer.from('again')])).created, false)
    assert.ok((await fs.stat(file)).mtimeMs > Date.now() - 60_000)
  })

  it('shares directory fsyncs between concurrent commits to one shard', async () => {
    const store = await createFsBlobStore({ dir: await tmpDir() })
    const mates = shardMates('group', 24)
    const results = await Promise.all(mates.map((m) => putChunks(store, [Buffer.from(m)])))
    assert.equal(new Set(results.map((r) => r.id.slice(0, 2))).size, 1)
    for (const r of results) assert.equal(await store.has(r.id), true)
  })

  it('lets exactly one of two concurrent writers of the same bytes create the blob', async () => {
    const store = await createFsBlobStore({ dir: await tmpDir() })
    for (let i = 0; i < 5; i++) {
      const bytes = Buffer.from(`race ${i}`)
      const results = await Promise.all(Array.from({ length: 8 }, () => putChunks(store, [bytes])))
      assert.equal(results.filter((r) => r.created).length, 1)
    }
  })

  it('treats ids that are not lower-case sha256 hex as missing, never as paths', async () => {
    const store = await createFsBlobStore({ dir: await tmpDir() })
    for (const id of ['../../etc/passwd', 'A'.repeat(64), ''] as BlobId[]) {
      await assert.rejects(store.get(id), isCode('BLOB_NOT_FOUND'))
      assert.equal(await store.has(id), false)
      assert.equal(await store.size(id), null)
      await store.delete(id)
    }
  })

  it('accepts a live signal on every call', async () => {
    const store = await createFsBlobStore({ dir: await tmpDir() })
    const { signal } = new AbortController()
    const { id } = await putChunks(store, [Buffer.from('live')])
    assert.equal(String(await readAll(await store.get(id, { start: 1, end: 3 }, signal))), 'iv')
    assert.equal(await store.has(id, signal), true)
    assert.equal(await store.size(id, signal), 4)
    for await (const page of store.list(signal)) assert.deepEqual(page, [id])
    assert.deepEqual(await store.sweep(() => true, { graceMs: 0 }, signal), { removed: 0, bytes: 0 })
    await store.delete(id, signal)
    assert.equal(await store.has(id), false)
  })

  it('lists only well-formed blob files in their own shard', async () => {
    const dir = await tmpDir()
    const store = await createFsBlobStore({ dir, pageSize: 2 })
    const ids = new Set<BlobId>()
    for (let i = 0; i < 5; i++) ids.add((await putChunks(store, [Buffer.from(`l${i}`)])).id)
    await fs.mkdir(path.join(dir, 'zz'))
    await fs.mkdir(path.join(dir, 'ab'), { recursive: true })
    await fs.writeFile(path.join(dir, 'ab', 'notes.txt'), '')
    await fs.writeFile(path.join(dir, 'ab', sha('elsewhere').replace(/^ab/, 'cd')), '')
    const pages: (readonly BlobId[])[] = []
    for await (const page of store.list()) pages.push(page)
    assert.deepEqual(new Set(pages.flat()), ids)
    assert.deepEqual(
      pages.map((p) => p.length),
      [2, 2, 1],
    )
    const stop = new AbortController()
    const seen: BlobId[] = []
    await assert.rejects(async () => {
      for await (const page of store.list(stop.signal)) {
        seen.push(...page)
        stop.abort()
      }
    }, /AbortError|aborted/)
    assert.equal(seen.length, 2)
  })

  it('rejects a write with the reason of an aborted writer signal', async () => {
    const store = await createFsBlobStore({ dir: await tmpDir() })
    const reason = new Error('client went away')
    const writer = store.writer(AbortSignal.abort(reason))
    await assert.rejects(writer.write(Buffer.from('x')), (err) => err === reason)
    await assert.rejects(writer.commit(), (err) => err === reason)
    await assert.rejects(writer.commit(), isCode('BLOB_IO'))
  })

  it('maps I/O failures to temporary BLOB_IO', async () => {
    const dir = await tmpDir()
    const store = await createFsBlobStore({ dir })
    const tmp = path.join(dir, 'tmp')

    await fs.rm(tmp, { recursive: true })
    const noTmp = store.writer()
    await assert.rejects(
      noTmp.write(Buffer.from('x')),
      (err) => isCode('BLOB_IO')(err) && (err as StoreError).temporary,
    )
    await noTmp.abort()

    await fs.mkdir(tmp)
    const linkFails = store.writer()
    await linkFails.write(Buffer.from('link fails'))
    await fs.rm(tmp, { recursive: true })
    await assert.rejects(linkFails.commit(), isCode('BLOB_IO'))
    await fs.mkdir(tmp)

    const blocked = 'shard is a file'
    await fs.writeFile(path.join(dir, sha(blocked).slice(0, 2)), '')
    await assert.rejects(putChunks(store, [Buffer.from(blocked)]), isCode('BLOB_IO'))

    const { id } = await putChunks(store, [Buffer.from('unreadable')])
    const shard = path.join(dir, id.slice(0, 2))
    await fs.chmod(path.join(shard, id), 0)
    await assert.rejects(store.get(id), isCode('BLOB_IO'))
    await fs.chmod(shard, 0)
    await assert.rejects(store.has(id), isCode('BLOB_IO'))
    await fs.chmod(shard, 0o755)
  })
})

describe('blob-fs sweep', () => {
  it('removes stale tmp files but keeps young ones and those of open writers', async () => {
    const dir = await tmpDir()
    const store = await createFsBlobStore({ dir })
    const tmp = path.join(dir, 'tmp')
    await fs.writeFile(path.join(tmp, 'stale.tmp'), 'x')
    await fs.utimes(path.join(tmp, 'stale.tmp'), old, old)
    await fs.writeFile(path.join(tmp, 'young.tmp'), 'x')
    const open = store.writer()
    await open.write(Buffer.from('in flight'))
    const [openFile] = (await fs.readdir(tmp)).filter((n) => n !== 'stale.tmp' && n !== 'young.tmp')
    await fs.utimes(path.join(tmp, openFile as string), old, old)
    assert.deepEqual(await store.sweep(all, { graceMs: 60_000 }), { removed: 0, bytes: 0 })
    assert.deepEqual((await fs.readdir(tmp)).sort(), [openFile, 'young.tmp'].sort())
    const { id } = await open.commit()
    assert.equal(await store.has(id), true)
  })

  it('settles blobs a crashed sweep moved aside: restores fresh or referenced ones, deletes the rest', async () => {
    const dir = await tmpDir()
    const store = await createFsBlobStore({ dir })
    const tmp = path.join(dir, 'tmp')
    const names = ['fresh', 'referenced', 'garbage', 'present']
    const id = new Map<string, BlobId>()
    for (const name of names) id.set(name, (await putChunks(store, [Buffer.from(name)])).id)
    const file = (blob: string) => path.join(dir, blob.slice(0, 2), blob)
    for (const [name, blob] of id) {
      const aside = path.join(tmp, `gc-${blob}-x`)
      await fs.link(file(blob), aside)
      if (name !== 'present') await fs.rm(file(blob))
      if (name !== 'fresh') await fs.utimes(aside, old, old)
    }
    const keep = new Set([id.get('referenced'), id.get('present')])
    assert.deepEqual(await store.sweep((blob) => keep.has(blob), { graceMs: 60_000 }), {
      removed: 1,
      bytes: 'garbage'.length,
    })
    assert.deepEqual(await fs.readdir(tmp), [])
    for (const [name, blob] of id) {
      if (name === 'garbage') assert.equal(await store.has(blob), false)
      else assert.equal(String(await readAll(await store.get(blob))), name)
    }
  })
})
