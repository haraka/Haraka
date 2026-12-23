import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createS3Client } from 'haraka/blob-s3'
import { createFsDest, createS3Dest, type Dest, openDest } from '../../src/backup/dest.ts'
import { configuredDrivers } from '../../src/backup/drivers.ts'
import { listSets, runBackup, runRestore } from '../../src/backup/engine.ts'
import { type S3Mock, startS3Mock } from '../../../haraka/test/blob-s3/s3mock.ts'
import { light, sha, tmpdir, tree } from './support.ts'

const tmp = tmpdir('haraka-backup-dest-')
let mock: Promise<S3Mock> | undefined
after(async () => {
  await (await mock)?.stop()
  tmp.remove()
})
let n = 0

async function s3Dest(): Promise<Dest> {
  mock ??= startS3Mock('haraka-v4-backup-s3mock')
  const bucket = `backup-${process.pid}-${Date.now()}-${n++}`
  const client = createS3Client({
    endpoint: (await mock).endpoint,
    bucket,
    accessKeyId: 'test',
    secretAccessKey: 'test',
    forcePathStyle: true,
  })
  await client.createBucket()
  return createS3Dest(client, { bucket, prefix: 'nightly/' })
}

const kinds: [string, () => Promise<Dest>][] = [
  ['directory', async () => createFsDest(path.join(tmp.path, `fs-${n++}`))],
  ['s3 (adobe/s3mock)', s3Dest],
]

for (const [kind, open] of kinds) {
  describe(`destination: ${kind}`, () => {
    it('stores, lists with sizes, reads back and deletes objects', async () => {
      const dest = await open()
      const file = path.join(tmp.path, `src-${n++}`)
      fs.writeFileSync(file, 'hello world')
      await dest.putFile('a/b/one.txt', file, 5)
      await dest.putBytes('a/two.txt', Buffer.from('two'))
      await dest.putBytes('a/two.txt', Buffer.from('two again'))
      assert.equal(Buffer.from((await dest.getBytes('a/b/one.txt')) as Uint8Array).toString(), 'hello')
      assert.equal(await dest.getBytes('a/missing'), null)
      assert.deepEqual([...(await dest.list('a/')).entries()].sort(), [
        ['a/b/one.txt', 5],
        ['a/two.txt', 9],
      ])
      assert.deepEqual([...(await dest.list('a/b/')).keys()], ['a/b/one.txt'])
      assert.deepEqual([...(await dest.list('nothing/')).keys()], [])
      const target = path.join(tmp.path, `got-${n++}`, 'x.txt')
      assert.equal(await dest.getFile('a/two.txt', target, 0o640), 9)
      assert.equal(fs.readFileSync(target, 'utf8'), 'two again')
      assert.equal(fs.statSync(target).mode & 0o777, 0o640)
      await dest.delete('a/two.txt')
      await dest.delete('a/two.txt')
      assert.deepEqual([...(await dest.list('')).keys()], ['a/b/one.txt'])
      const scratch = await dest.scratch()
      assert.ok(fs.statSync(scratch.dir).isDirectory())
      await scratch.remove()
      assert.equal(fs.existsSync(scratch.dir), false)
    })

    it('takes a signal on every call', async () => {
      const dest = await open()
      const { signal } = new AbortController()
      const file = path.join(tmp.path, `sig-${n++}`)
      fs.writeFileSync(file, 'signal')
      await dest.putFile('s/one', file, 6, signal)
      await dest.putBytes('s/two', Buffer.from('2'), signal)
      assert.equal(Buffer.from((await dest.getBytes('s/two', signal)) as Uint8Array).toString(), '2')
      assert.equal(await dest.getBytes('s/missing', signal), null)
      assert.deepEqual([...(await dest.list('s/', signal)).keys()].sort(), ['s/one', 's/two'])
      assert.equal(await dest.getFile('s/one', path.join(tmp.path, `sig-got-${n++}`), 0o600, signal), 6)
      await dest.delete('s/one', signal)
      await dest.delete('s/one', signal)
      assert.deepEqual([...(await dest.list('s/')).keys()], ['s/two'])
    })

    it('refuses a file shorter than its size and keys that could leave the destination', async () => {
      const dest = await open()
      const file = path.join(tmp.path, `short-${n++}`)
      fs.writeFileSync(file, 'abc')
      await assert.rejects(dest.putFile('short', file, 10), /has 3 bytes, not 10/)
      assert.equal(await dest.getBytes('short'), null, 'nothing partial is left')
      for (const key of ['../x', 'a//b', '/abs', 'a/./b', ''])
        await assert.rejects(dest.putBytes(key, Buffer.from('x')), /invalid backup key/, key)
    })

    it('sends a file over 8 MiB whole', async () => {
      const dest = await open()
      const file = path.join(tmp.path, `big-${n++}`)
      const bytes = Buffer.alloc(9 * 1024 * 1024 + 7)
      for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i % 251
      fs.writeFileSync(file, bytes)
      await dest.putFile('big.bin', file, bytes.length)
      assert.deepEqual([...(await dest.list('')).entries()], [['big.bin', bytes.length]])
      const target = path.join(tmp.path, `big-got-${n++}`)
      await dest.getFile('big.bin', target, 0o600)
      assert.equal(sha(fs.readFileSync(target)), sha(bytes))
      const short = path.join(tmp.path, `big-short-${n++}`)
      fs.writeFileSync(short, bytes.subarray(0, 9 * 1024 * 1024))
      await assert.rejects(dest.putFile('big2.bin', short, bytes.length), /has \d+ bytes, not/)
    })
  })
}

describe('a backup to an S3 bucket', () => {
  it('backs up, sends only new segments the next day, and restores byte for byte', async () => {
    const dest = await s3Dest()
    const box = await light(tmp.path, `s3box-${n++}`)
    const run = (day: number) =>
      box.contributors().then(async (contributors) =>
        runBackup({
          root: box.root,
          context: { config: box.config, log: box.log },
          dest,
          contributors,
          drivers: await configuredDrivers(box.config),
          skip: [],
          keep: null,
          now: () => Date.UTC(2026, 11, 1 + day),
          log: box.log,
        }),
      )
    const first = await run(0)
    const second = await run(1)
    assert.ok(first.sharedCopied >= 3)
    assert.equal(second.sharedCopied, 0)
    assert.deepEqual(
      (await listSets(dest)).map((s) => [s.date, s.complete, s.latest]),
      [
        ['2026-12-01', true, false],
        ['2026-12-02', true, true],
      ],
    )
    const before = tree(box.root, (rel) => /sqlite|search|tmp|\.backup-lock/.test(rel))
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const restored = await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest,
      contributors: await box.contributors(),
      log: box.log,
    })
    assert.deepEqual(restored.problems, [])
    assert.deepEqual(
      tree(box.root, (rel) => /sqlite|search|tmp|\.backup-lock/.test(rel)),
      before,
    )
  })

  it('needs the connection of store.ini [s3] for an s3:// destination', () => {
    assert.throws(
      () => openDest('s3://bucket/prefix', { region: 'us-east-1', force_path_style: false }),
      /store\.ini \[s3\]/,
    )
    const dest = openDest('s3://bucket/some/prefix/', {
      endpoint: 'http://127.0.0.1:1',
      region: 'us-east-1',
      access_key_id: 'a',
      secret_access_key: 'b',
      session_token: 't',
      force_path_style: true,
    })
    assert.equal(dest.location, 's3://bucket/some/prefix/')
    const plain = {
      endpoint: 'http://127.0.0.1:1',
      region: 'us-east-1',
      access_key_id: 'a',
      secret_access_key: 'b',
      force_path_style: false,
    }
    for (const [spec, location] of [
      ['s3://bucket', 's3://bucket/'],
      ['s3://bucket/', 's3://bucket/'],
      ['s3://bucket/a//', 's3://bucket/a/'],
    ])
      assert.equal(openDest(spec as string, plain).location, location)
  })
})
