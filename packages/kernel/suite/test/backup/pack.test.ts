import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createPackBlobStore } from '#blob-pack'
import type { BlobId } from 'haraka/core'
import { createFsDest, type Dest } from '../../src/backup/dest.ts'
import { configuredDrivers } from '../../src/backup/drivers.ts'
import { listSets, runBackup, runRestore } from '../../src/backup/engine.ts'
import { light, sha, tmpdir } from './support.ts'

const tmp = tmpdir('haraka-backup-pack-')
after(() => tmp.remove())
let n = 0

const payload = (i: number) => Buffer.alloc(1000, (i * 7) % 251)
const read = async (store: Awaited<ReturnType<typeof createPackBlobStore>>, id: BlobId) => {
  const chunks: Uint8Array[] = []
  for await (const c of await store.get(id)) chunks.push(c)
  return Buffer.concat(chunks)
}

describe('the blob pack in a backup', () => {
  it('survives a compaction that deletes a segment while the segments are copied', async () => {
    const box = await light(tmp.path, `compact-${n++}`, { segments: 0 })
    const packDir = path.join(box.dataDir, 'blobs-pack')
    const store = await createPackBlobStore({ dir: packDir, segmentBytes: 16 * 1024 })
    const ids: BlobId[] = []
    for (let i = 0; i < 60; i++) {
      const w = store.writer()
      await w.write(payload(i))
      ids.push((await w.commit()).id)
    }
    // the first segment keeps three blobs: sparse enough to be compacted
    const doomed = ids.slice(3, 14)
    for (const id of doomed) await store.delete(id)
    const survivors = ids.filter((id) => !doomed.includes(id))
    const before = fs.readdirSync(path.join(packDir, 'segments')).sort()
    const base = createFsDest(path.join(tmp.path, `dest-${n++}`))
    let compacted = false
    const dest: Dest = {
      ...base,
      async list(prefix, signal) {
        // the backup's first look at the blob area: the compaction a collection started runs now
        if (prefix === 'blobs-pack/' && !compacted) {
          compacted = true
          // a full active segment: the compaction copies the live blobs into a segment the backup has not listed
          for (let i = 100; i < 130; i++) {
            const w = store.writer()
            await w.write(payload(i))
            await w.commit()
          }
          assert.ok((await store.compact()).segments >= 1)
        }
        return base.list(prefix, signal)
      },
    }
    await runBackup({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest,
      contributors: await box.contributors(),
      drivers: await configuredDrivers(box.config),
      skip: [],
      keep: null,
      log: box.log,
    })
    const after = fs.readdirSync(path.join(packDir, 'segments')).sort()
    assert.ok(!after.includes(before[0] as string) && after.length >= before.length - 1, 'a segment was compacted away')
    await store.close()
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const restored = await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest: base,
      contributors: await box.contributors(),
      log: box.log,
    })
    assert.deepEqual(restored.problems, [])
    const copy = await createPackBlobStore({ dir: path.join(box.root, 'data', 'blobs-pack') })
    try {
      for (const id of survivors) assert.equal(sha(await read(copy, id)), sha(payload(ids.indexOf(id))))
    } finally {
      await copy.close()
    }
    assert.equal((await listSets(base)).length, 1)
  })

  it('adopts a copy of the segment a store process was still writing, cut inside a record', async () => {
    const box = await light(tmp.path, `torn-${n++}`, { segments: 40 })
    const dir = path.join(box.dataDir, 'blobs-pack')
    const copyDir = path.join(tmp.path, `torn-copy-${n++}`)
    fs.mkdirSync(path.join(copyDir, 'segments'), { recursive: true })
    const names = fs.readdirSync(path.join(dir, 'segments')).sort()
    for (const name of names) fs.copyFileSync(path.join(dir, 'segments', name), path.join(copyDir, 'segments', name))
    const last = path.join(copyDir, 'segments', names.at(-1) as string)
    fs.truncateSync(last, fs.statSync(last).size - 300)
    const store = await createPackBlobStore({ dir: copyDir })
    try {
      assert.deepEqual((await store.verify()).problems, [])
    } finally {
      await store.close()
    }
  })
})
