import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { BlobId } from '#core'
import { StoreError } from 'haraka-suite/store'
import { closedPort } from '@haraka/testing'
import { blobStoreConformance, listAll, putChunks, readAll } from '../../../../../conformance/store/blob-kit.ts'
import { createS3BlobStore, createS3Client, parseListPage, type S3BlobStoreOptions } from '../../src/blob-s3/index.ts'
import { type S3Mock, startS3Mock } from './s3mock.ts'

let started: Promise<S3Mock> | undefined
const mock = () => {
  started ??= startS3Mock('haraka-v4-t2s-s3mock')
  return started
}
const servers: http.Server[] = []
after(async () => {
  for (const server of servers) server.closeAllConnections()
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  await (await started)?.stop()
})

let buckets = 0
async function bucketStore(extra: Partial<S3BlobStoreOptions> = {}) {
  const { endpoint } = await mock()
  const store = createS3BlobStore({
    endpoint,
    bucket: `haraka-${process.pid}-${++buckets}`,
    accessKeyId: 'test',
    secretAccessKey: 'test',
    forcePathStyle: true,
    ...extra,
  })
  await store.client.createBucket()
  return store
}

const isCode = (code: string, temporary?: boolean) => (err: unknown) =>
  err instanceof StoreError && err.code === code && (temporary === undefined || err.temporary === temporary)
const old = new Date(Date.now() - 86_400_000)

blobStoreConformance('s3 (adobe/s3mock)', async () => ({
  store: await bucketStore({ pageSize: 7, prefix: 'kit/' }),
  destroy: async () => {},
  ageResolutionMs: 1000,
}))

/** a scripted HTTP server for the responses s3mock never gives */
async function scripted(handler: http.RequestListener) {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const store = createS3BlobStore({
    endpoint: `http://127.0.0.1:${port}`,
    bucket: 'b',
    accessKeyId: 'a',
    secretAccessKey: 's',
    forcePathStyle: true,
  })
  return { store }
}

describe('blob-s3', () => {
  it('keys objects as prefix + sha256 and lists only those', async () => {
    const store = await bucketStore({ prefix: 'mail/blobs/' })
    const { id } = await putChunks(store, [Buffer.from('prefixed')])
    const raw = await store.client.listPage('', null, 1000)
    assert.deepEqual(
      raw.objects.map((o) => o.key),
      [`mail/blobs/${id}`],
    )
    const put = await store.client.request('PUT', 'mail/blobs/not-a-hash', { body: Buffer.from('x') })
    await put.body?.cancel()
    assert.deepEqual(await listAll(store), [id])
    await store.client.createBucket()
  })

  it('spools large writes to tmpDir and cleans up after commit and abort', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blob-s3-'))
    const store = await bucketStore({ tmpDir, spoolBytes: 4 })
    const bytes = Buffer.from('spooled to a file in pieces')
    const writer = store.writer()
    for (let i = 0; i < bytes.length; i += 3) await writer.write(bytes.subarray(i, i + 3))
    assert.equal((await fs.readdir(tmpDir)).length, 1)
    const { id, created } = await writer.commit()
    assert.equal(created, true)
    assert.equal(String(await readAll(await store.get(id))), String(bytes))
    assert.deepEqual(await fs.readdir(tmpDir), [])
    const aborted = store.writer()
    await aborted.write(bytes)
    await aborted.abort()
    assert.deepEqual(await fs.readdir(tmpDir), [])
  })

  it('sweeps stale spool files, keeps young ones and those of open writers', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blob-s3-'))
    const store = await bucketStore({ tmpDir, spoolBytes: 0 })
    const open = store.writer()
    await open.write(Buffer.from('open'))
    const [openFile = ''] = await fs.readdir(tmpDir)
    for (const name of [openFile, 'haraka-blob-s3-stale.spool', 'unrelated']) {
      await fs.writeFile(path.join(tmpDir, name), 'x', { flag: 'a' })
      await fs.utimes(path.join(tmpDir, name), old, old)
    }
    await fs.writeFile(path.join(tmpDir, 'haraka-blob-s3-young.spool'), 'x')
    // a spool another process removes between readdir and stat looks like a dangling link
    await fs.symlink(path.join(tmpDir, 'gone'), path.join(tmpDir, 'haraka-blob-s3-gone.spool'))
    assert.deepEqual(await store.sweep(() => true, { graceMs: 60_000 }), { removed: 0, bytes: 0 })
    assert.deepEqual(
      (await fs.readdir(tmpDir)).sort(),
      [openFile, 'haraka-blob-s3-gone.spool', 'haraka-blob-s3-young.spool', 'unrelated'].sort(),
    )
    await open.abort()
  })

  it('maps S3 errors to BLOB_IO: a missing bucket is permanent, an unreachable server temporary', async () => {
    const { endpoint } = await mock()
    const opts = { endpoint, accessKeyId: 'a', secretAccessKey: 's', forcePathStyle: true }
    const store = createS3BlobStore({ ...opts, bucket: 'no-such-bucket' })
    await assert.rejects(
      putChunks(store, [Buffer.from('x')]),
      (err) => isCode('BLOB_IO', false)(err) && /NoSuchBucket/.test(String(err)),
    )
    const down = createS3BlobStore({ ...opts, endpoint: `http://127.0.0.1:${await closedPort()}`, bucket: 'b' })
    await assert.rejects(down.has(`${'0'.repeat(64)}` as BlobId), isCode('BLOB_IO', true))
    const spoolFails = createS3BlobStore({ ...opts, bucket: 'b', spoolBytes: 0, tmpDir: '/nonexistent/dir' })
    await assert.rejects(spoolFails.writer().write(Buffer.from('x')), isCode('BLOB_IO', true))
  })

  it('treats ids that are not sha256 hex as missing', async () => {
    const store = await bucketStore()
    const id = 'x/../y' as BlobId
    await assert.rejects(store.get(id), isCode('BLOB_NOT_FOUND'))
    assert.equal(await store.has(id), false)
    assert.equal(await store.size(id), null)
    await store.delete(id)
  })

  it('rejects writes with the reason of an aborted writer signal', async () => {
    const store = await bucketStore()
    const reason = new Error('gone')
    const writer = store.writer(AbortSignal.abort(reason))
    await assert.rejects(writer.write(Buffer.from('x')), (err) => err === reason)
    await assert.rejects(writer.commit(), (err) => err === reason)
  })

  it('reports 5xx and 429 as temporary, other statuses with the status text when there is no XML', async () => {
    const statuses = [503, 429, 400]
    const { store } = await scripted((_req, res) => {
      res.statusCode = statuses.shift() ?? 500
      res.end(res.statusCode === 400 ? '' : '<Error><Code>SlowDown</Code></Error>')
    })
    const id = '0'.repeat(64) as BlobId
    await assert.rejects(store.delete(id), (err) => isCode('BLOB_IO', true)(err) && /503 SlowDown/.test(String(err)))
    await assert.rejects(store.has(id), isCode('BLOB_IO', true))
    await assert.rejects(
      store.delete(id),
      (err) => isCode('BLOB_IO', false)(err) && /400 Bad Request/.test(String(err)),
    )
  })

  it('sweep re-checks each candidate just before deleting it', async () => {
    const [gone, refreshed, stale] = ['1', '2', '3'].map((c) => c.repeat(64))
    const deleted: string[] = []
    const { store } = await scripted((req, res) => {
      const key = req.url?.split('?')[0]?.split('/').pop()
      if (req.method === 'GET') {
        const entry = (k: string | undefined) =>
          `<Contents><Key>${k}</Key><LastModified>2001-01-01T00:00:00.000Z</LastModified><Size>5</Size></Contents>`
        return res.end(
          `<ListBucketResult>${[gone, refreshed, stale].map(entry).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`,
        )
      }
      if (req.method === 'HEAD') {
        res.statusCode = key === gone ? 404 : 200
        res.setHeader('last-modified', key === refreshed ? new Date().toUTCString() : old.toUTCString())
        return res.end()
      }
      deleted.push(key as string)
      res.statusCode = 204
      res.end()
    })
    assert.deepEqual(await store.sweep(() => false, { graceMs: 60_000 }), { removed: 1, bytes: 5 })
    assert.deepEqual(deleted, [stale])
  })
})

describe('blob-s3 client', () => {
  const opts = {
    endpoint: 'https://s3.eu-west-1.amazonaws.com/',
    bucket: 'my-bucket',
    accessKeyId: 'a',
    secretAccessKey: 's',
  }

  it('builds virtual-hosted and path-style URLs with each key segment encoded', () => {
    assert.equal(
      createS3Client(opts).url('a b/c', { 'list-type': '2' }).href,
      'https://my-bucket.s3.eu-west-1.amazonaws.com/a%20b/c?list-type=2',
    )
    assert.equal(
      createS3Client({ ...opts, forcePathStyle: true }).url(null).href,
      'https://s3.eu-west-1.amazonaws.com/my-bucket/',
    )
  })

  it('parses ListObjectsV2 pages, decoding XML entities', () => {
    const page = parseListPage(
      '<ListBucketResult><Contents><Key>a&amp;b&#47;&#x41;&lt;&gt;&quot;&apos;&bogus;</Key><Size>3</Size>' +
        '<LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents><IsTruncated>true</IsTruncated>' +
        '<NextContinuationToken>tok&amp;</NextContinuationToken></ListBucketResult>',
    )
    assert.deepEqual(page, {
      objects: [{ key: 'a&b/A<>"\'&bogus;', size: 3, lastModified: Date.parse('2026-01-01T00:00:00.000Z') }],
      next: 'tok&',
    })
    assert.deepEqual(parseListPage('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>'), {
      objects: [],
      next: null,
    })
    // out-of-range or surrogate numeric entities must not throw RangeError
    const bad = parseListPage(
      '<ListBucketResult><Contents><Key>a&#x110000;&#99999999999;&#xD800;b</Key><Size>1</Size>' +
        '<LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents><IsTruncated>false</IsTruncated></ListBucketResult>',
    )
    assert.equal(bad.objects[0]?.key, 'a&#x110000;&#99999999999;&#xD800;b')
  })
})
