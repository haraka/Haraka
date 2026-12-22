import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { after, describe, it } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import { createLogger } from 'haraka/core'
import { createFsDest, type Dest } from '../../src/backup/dest.ts'
import { configuredDrivers } from '../../src/backup/drivers.ts'
import { runBackup } from '../../src/backup/engine.ts'
import { enterGc, lockDirOf, pinGc, STALE_MS } from '../../src/backup/lock.ts'
import { createMaintenance } from '../../src/store-maintenance.ts'
import { light, tmpdir } from './support.ts'

const tmp = tmpdir('haraka-backup-lock-')
after(() => tmp.remove())
let n = 0
const root = () => fs.mkdtempSync(path.join(tmp.path, `r${n++}-`))

function maintenance(r: string, runs: string[]) {
  return createMaintenance({
    log: createLogger({ sinks: [] }, { scope: 'admin' }),
    kv: () => createMemoryKv(),
    schedule: true,
    gc: {
      intervalMs: 1000,
      async run() {
        runs.push('gc')
        return { removed: 0, bytes: 0 }
      },
      enter: () => enterGc(r),
    },
    sweep: null,
  })
}

describe('the garbage collection and a backup exclude each other', () => {
  it('cannot run between the database copy and the blob copy of a backup', async () => {
    const box = await light(tmp.path, `window-${n++}`, { segments: 3 })
    const runs: string[] = []
    const m = maintenance(box.root, runs)
    const base = createFsDest(path.join(tmp.path, `dest-${n++}`))
    const tried: (string | null)[] = []
    const dest: Dest = {
      ...base,
      async putFile(key, file, size, signal) {
        // the first blob object: the databases are copied, the blobs are not
        if (key.startsWith('blobs-pack/') && tried.length === 0) {
          tried.push((await m.gc(false)) === null ? 'refused' : 'ran')
          await m.tick()
        }
        return base.putFile(key, file, size, signal)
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
    assert.deepEqual(tried, ['refused'])
    assert.deepEqual(runs, [], 'neither the manual nor the scheduled GC ran')
    assert.notEqual(await m.gc(false), null, 'the window closed with the backup')
    assert.deepEqual(runs, ['gc'])
  })

  it('lets the garbage collection run again once the backup released the pin, and not a dry run before', async () => {
    const r = root()
    const runs: string[] = []
    const m = maintenance(r, runs)
    const release = await pinGc(r)
    assert.equal(await m.gc(false), null)
    assert.deepEqual(await m.gc(true), { removed: 0, bytes: 0 }, 'a dry run changes nothing and is not held off')
    await release()
    assert.notEqual(await m.gc(false), null)
  })

  it('makes a backup wait for a running collection, then go on', async () => {
    const r = root()
    const leave = (await enterGc(r)) as () => Promise<void>
    const waits: string[] = []
    let pinned = false
    const pending = pinGc(r, { onWait: (w) => waits.push(w) }).then((release) => {
      pinned = true
      return release
    })
    await sleep(700)
    assert.equal(pinned, false)
    assert.equal(await enterGc(r), null, 'and no collection starts meanwhile')
    await leave()
    await (await pending)()
    assert.equal(waits.length, 1)
    assert.deepEqual(fs.readdirSync(lockDirOf(r)), [])
  })

  it('stops waiting for a collection that does not end, and frees the pin', async () => {
    const r = root()
    const leave = (await enterGc(r)) as () => Promise<void>
    await assert.rejects(pinGc(r, { waitMs: 50 }), /still running/)
    await leave()
    await (await pinGc(r))()
  })

  it('allows one backup at a time, and takes over the pin of a dead one', async () => {
    const r = root()
    const release = await pinGc(r)
    await assert.rejects(pinGc(r), /another backup is running/)
    await release()
    const dead = path.join(lockDirOf(r), 'backup')
    fs.writeFileSync(dead, '{}')
    const old = new Date(Date.now() - STALE_MS - 1000)
    fs.utimesSync(dead, old, old)
    await (await pinGc(r))()
  })

  it('ignores the marker of a collection that died', async () => {
    const r = root()
    fs.mkdirSync(lockDirOf(r), { recursive: true })
    const dead = path.join(lockDirOf(r), 'gc-dead')
    fs.writeFileSync(dead, '{}')
    const old = new Date(Date.now() - STALE_MS - 1000)
    fs.utimesSync(dead, old, old)
    await (await pinGc(r))()
    assert.equal(fs.existsSync(dead), false)
  })
})
