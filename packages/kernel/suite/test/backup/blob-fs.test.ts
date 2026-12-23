import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createFsBlobStore } from 'haraka/blob-fs'
import { createFsDest, type Dest } from '../../src/backup/dest.ts'
import { configuredDrivers } from '../../src/backup/drivers.ts'
import { runBackup, runRestore } from '../../src/backup/engine.ts'
import { blobFsBackup } from '../../src/store-blob-fs-backup.ts'
import { light, tmpdir, tree } from './support.ts'

const tmp = tmpdir('haraka-backup-blobfs-')
after(() => tmp.remove())
let n = 0
const noopSink = {
  scratch: '',
  file: async () => undefined,
  shared: async () => 'copied' as const,
  note: () => undefined,
  exclude: () => undefined,
  excluded: () => false,
}

async function fsBox() {
  const box = await light(tmp.path, `fs-${n++}`, {
    segments: 1,
    ini: `[main]\ndriver=sqlite\nblob=fs\n[sqlite]\ndir=data/accounts\n[fs]\ndir=data/blobs\n`,
  })
  const store = await createFsBlobStore({ dir: path.join(box.dataDir, 'blobs') })
  for (let i = 0; i < 5; i++) {
    const w = store.writer()
    await w.write(Buffer.alloc(100 + i, i))
    await w.commit()
  }
  await store.close()
  fs.writeFileSync(path.join(box.dataDir, 'blobs', 'README'), 'not a shard')
  fs.mkdirSync(path.join(box.dataDir, 'blobs', 'ab'), { recursive: true })
  fs.writeFileSync(path.join(box.dataDir, 'blobs', 'ab', 'not-a-hash'), 'x')
  return box
}

const run = async (box: Awaited<ReturnType<typeof fsBox>>, dest: Dest) =>
  runBackup({
    root: box.root,
    context: { config: box.config, log: box.log },
    dest,
    contributors: await box.contributors(),
    drivers: await configuredDrivers(box.config),
    skip: [],
    keep: null,
    log: box.log,
  })

describe('the fs blob store in a backup', () => {
  it('sends each blob file once, skips what is no blob, and restores them all', async () => {
    const box = await fsBox()
    const base = createFsDest(path.join(tmp.path, `dest-${n++}`))
    assert.equal((await run(box, base)).sharedCopied, 5)
    assert.equal((await run(box, base)).sharedCopied, 0)
    const before = tree(
      path.join(box.dataDir, 'blobs'),
      (rel) => rel === 'README' || rel.endsWith('not-a-hash') || rel.startsWith('tmp'),
    )
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const restored = await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest: base,
      contributors: await box.contributors(),
      log: box.log,
    })
    assert.deepEqual(restored.problems, [])
    assert.deepEqual(tree(path.join(box.dataDir, 'blobs')), before)
  })

  it('goes on when a blob is deleted by a collection meanwhile, and reports a missing or short one after a restore', async () => {
    const box = await fsBox()
    const base = createFsDest(path.join(tmp.path, `dest-${n++}`))
    const [first] = Object.keys(tree(path.join(box.dataDir, 'blobs'))).filter((f) =>
      /^[0-9a-f]{2}\/[0-9a-f]{64}$/.test(f),
    )
    let removed = false
    const dest: Dest = {
      ...base,
      async list(prefix, signal) {
        if (prefix === 'blobs/' && !removed) {
          removed = true
          fs.rmSync(path.join(box.dataDir, 'blobs', first as string))
        }
        return base.list(prefix, signal)
      },
    }
    assert.equal((await run(box, dest)).sharedCopied, 4)
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest: base,
      contributors: await box.contributors(),
      log: box.log,
    })
    const ctx = { root: box.root, config: box.config, log: box.log }
    const source = {
      notes: { dir: 'data/blobs' },
      files: () => [],
      shared: () => [
        { area: 'blobs', name: first as string, size: 100 },
        { area: 'blobs', name: 'ab/' + 'f'.repeat(64), size: 5 },
      ],
      readFile: async () => undefined,
      readShared: async () => undefined,
    }
    const problems = await blobFsBackup.verify(ctx, source, undefined)
    assert.deepEqual(problems, [`${first} is missing`, `ab/${'f'.repeat(64)} is missing`])
    const present = Object.keys(tree(path.join(box.dataDir, 'blobs'))).find((f) =>
      /^[0-9a-f]{2}\/[0-9a-f]{64}$/.test(f),
    ) as string
    const short = { ...source, shared: () => [{ area: 'blobs', name: present, size: 1_000_000 }] }
    assert.match((await blobFsBackup.verify(ctx, short, undefined))[0] as string, /has \d+ bytes, not 1000000/)
    const broken = {
      ...noopSink,
      shared: async () => Promise.reject(Object.assign(new Error('disk'), { code: 'EIO' })),
    }
    await assert.rejects(blobFsBackup.backup(ctx, broken, undefined), /disk/)
    assert.deepEqual(await blobFsBackup.verify(ctx, { ...source, notes: {} }, undefined), [])
    await blobFsBackup.restore(ctx, { ...source, notes: {} }, undefined)
    assert.deepEqual(await blobFsBackup.targets(ctx), [path.join(box.dataDir, 'blobs')])
  })

  it('does nothing when the config selects another blob store', async () => {
    const box = await light(tmp.path, `fs-other-${n++}`, { segments: 1 })
    const noop = {
      scratch: '',
      file: async () => undefined,
      shared: async () => 'copied' as const,
      note: () => undefined,
      exclude: () => undefined,
      excluded: () => false,
    }
    await blobFsBackup.backup({ root: box.root, config: box.config, log: box.log }, noop, undefined)
    assert.deepEqual(await blobFsBackup.targets({ root: box.root, config: box.config, log: box.log }), [])
  })
})
