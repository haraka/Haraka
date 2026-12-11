import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createS3Client } from 'haraka/blob-s3'
import {
  type ArchiveStore,
  checkKey,
  createFsArchive,
  createMemoryArchive,
  createS3Archive,
  listAll,
  readJson,
  segment,
  writeJson,
} from '@haraka/retention'
import { type S3Mock, startS3Mock } from '../../../kernel/haraka/test/blob-s3/s3mock.ts'

const text = (b: Uint8Array | null) => (b === null ? null : Buffer.from(b).toString())

function archiveTests(name: string, open: () => Promise<{ archive: ArchiveStore; destroy(): Promise<void> }>) {
  it(`${name}: put, get, list in key order and pages, delete`, async () => {
    const { archive, destroy } = await open()
    try {
      assert.equal(await archive.get('a/missing'), null)
      await archive.put('a/b/2.eml', Buffer.from('two'))
      await archive.put('a/b/1.eml', Buffer.from('one'))
      await archive.put('a/c.json', Buffer.from('c'))
      await archive.put('z.json', Buffer.from('z'))
      await archive.put('a/b/1.eml', Buffer.from('one again'))
      assert.equal(text(await archive.get('a/b/1.eml')), 'one again')
      assert.deepEqual(await listAll(archive, 'a/'), ['a/b/1.eml', 'a/b/2.eml', 'a/c.json'])
      assert.deepEqual(await listAll(archive, ''), ['a/b/1.eml', 'a/b/2.eml', 'a/c.json', 'z.json'])
      assert.deepEqual(await listAll(archive, 'nothing/'), [])
      await archive.delete('a/b/1.eml')
      await archive.delete('a/b/1.eml')
      assert.deepEqual(await listAll(archive, 'a/b/'), ['a/b/2.eml'])
      await writeJson(archive, 'j/x.json', { n: 1 })
      assert.deepEqual(await readJson(archive, 'j/x.json'), { n: 1 })
      assert.equal(await readJson(archive, 'j/y.json'), null)
      for (let i = 0; i < 1001; i++) await archive.put(`many/${String(i).padStart(4, '0')}`, new Uint8Array(0))
      const pages = []
      for await (const page of archive.list('many/')) pages.push(page.length)
      assert.deepEqual(pages, [1000, 1])
    } finally {
      await destroy()
    }
  })

  it(`${name}: refuses keys that could leave the store`, async () => {
    const { archive, destroy } = await open()
    try {
      for (const key of ['../x', 'a/../../x', '/abs', 'a//b', '.hidden', 'a/./b', '', 'a\\..\\b'])
        await assert.rejects(archive.put(key, Buffer.from('x')), /invalid archive key/, key)
      await assert.rejects(listAll(archive, '../'), /invalid archive key/)
      await assert.rejects(listAll(archive, 'a'), /must end in \//)
    } finally {
      await destroy()
    }
  })
}

describe('archive stores', () => {
  it('segment encodes any string into one safe key segment', () => {
    for (const s of ['..', '.', '../../etc/passwd', 'a/b', '', 'ünï code', 'x\u0000y', '.git'])
      assert.equal(checkKey(segment(s)), segment(s))
    assert.equal(segment('alice@example.com'), 'alice=40example.com')
    assert.equal(segment('..'), '=2E.')
    assert.equal(segment(''), '=')
    assert.equal(segment('a/b'), 'a=2Fb')
  })

  archiveTests('memory', async () => ({ archive: createMemoryArchive(), destroy: async () => {} }))

  archiveTests('fs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-archive-'))
    return {
      archive: createFsArchive({ dir: path.join(dir, 'archive'), fsync: false }),
      destroy: async () => fs.rmSync(dir, { recursive: true, force: true }),
    }
  })

  it('fs: syncs by default, skips temporary files, removes emptied directories', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-archive-'))
    try {
      const archive = createFsArchive({ dir })
      assert.equal(archive.location, dir)
      await archive.put('held/a/1.eml', Buffer.from('x'))
      await archive.put('held/b/1.eml', Buffer.from('y'))
      fs.writeFileSync(path.join(dir, 'held', 'a', '2.eml.tmp-abc'), 'partial')
      assert.deepEqual(await listAll(archive, 'held/'), ['held/a/1.eml', 'held/b/1.eml'])
      fs.rmSync(path.join(dir, 'held', 'a', '2.eml.tmp-abc'))
      await archive.delete('held/a/1.eml')
      assert.equal(fs.existsSync(path.join(dir, 'held', 'a')), false)
      assert.equal(fs.existsSync(path.join(dir, 'held')), true)
      fs.writeFileSync(path.join(dir, 'held', 'b', '1.eml'), '')
      fs.chmodSync(path.join(dir, 'held', 'b'), 0o000)
      try {
        await assert.rejects(archive.get('held/b/1.eml'), { code: 'EACCES' })
        await assert.rejects(listAll(archive, 'held/'), { code: 'EACCES' })
      } finally {
        fs.chmodSync(path.join(dir, 'held', 'b'), 0o755)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  let s3: Promise<S3Mock> | undefined
  after(async () => (await s3)?.stop())
  archiveTests('s3 (adobe/s3mock)', async () => {
    s3 ??= startS3Mock('haraka-v4-retention-s3mock')
    const bucket = `retention-${process.pid}-${Date.now()}`
    const client = createS3Client({
      endpoint: (await s3).endpoint,
      bucket,
      accessKeyId: 'test',
      secretAccessKey: 'test',
      forcePathStyle: true,
    })
    await client.createBucket()
    const archive = createS3Archive(client, { bucket, prefix: 'r/' })
    assert.equal(archive.location, `s3://${bucket}/r/`)
    return { archive, destroy: async () => {} }
  })
})
