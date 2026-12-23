import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import type { BackupContributor } from 'haraka/backup'
import { createFsDest, type Dest } from '../../src/backup/dest.ts'
import { configuredDrivers } from '../../src/backup/drivers.ts'
import { listSets, runBackup, runRestore } from '../../src/backup/engine.ts'
import { light, type Light, tmpdir } from './support.ts'

const tmp = tmpdir('haraka-backup-append-')
after(() => tmp.remove())
let n = 0
const DAY = 86_400_000
const T0 = Date.UTC(2026, 11, 1, 3)

/** What the instance role of a backup server may do: list and put. */
function appendOnly(dir: string): Dest & { readonly calls: string[] } {
  const base = createFsDest(dir)
  const refuse = (what: string) => async () => {
    throw new Error(`s3 ${what}: 403 AccessDenied`)
  }
  const calls: string[] = []
  return {
    ...base,
    calls,
    getBytes: refuse('GET'),
    getFile: refuse('GET'),
    async delete() {
      calls.push('delete')
      throw new Error('s3 DELETE: 403 AccessDenied')
    },
  }
}

async function run(
  box: Light,
  dest: Dest,
  o: { day?: number; keep?: number | null; extra?: BackupContributor[] } = {},
) {
  return runBackup({
    root: box.root,
    context: { config: box.config, log: box.log },
    dest,
    contributors: await box.contributors(o.extra),
    drivers: await configuredDrivers(box.config),
    skip: [],
    keep: o.keep ?? 0,
    now: () => T0 + (o.day ?? 0) * DAY,
    log: box.log,
  })
}

const failing = (): BackupContributor => ({
  name: 'broken',
  version: 1,
  phase: 'file',
  covers: [],
  targets: async () => [],
  backup: async () => {
    throw new Error('the store is unreachable')
  },
  restore: async () => undefined,
  verify: async () => [],
})

describe('a destination that lists and puts, and refuses reads and deletes', () => {
  it('takes a full backup, an incremental one, a rerun of the day and --list', async () => {
    const box = await light(tmp.path, `ao-${n++}`)
    const dir = path.join(tmp.path, `dest-${n++}`)
    const dest = appendOnly(dir)
    const first = await run(box, dest)
    assert.ok(first.sharedCopied >= 3)
    const next = await run(box, dest, { day: 1 })
    assert.equal(next.sharedCopied, 0)
    fs.writeFileSync(path.join(box.root, 'config', 'secret.key'), 'changed today')
    const rerun = await run(box, dest, { day: 1 })
    assert.equal(rerun.sharedCopied, 0)
    assert.deepEqual(await listSets(dest), [
      { date: '2026-12-01', complete: true, latest: false },
      { date: '2026-12-02', complete: true, latest: true },
    ])
    assert.equal(fs.readFileSync(path.join(dir, 'latest.txt'), 'utf8'), '2026-12-02\n')
    assert.deepEqual(dest.calls, [])
    const key = path.join(dir, 'daily', '2026-12-02', 'config', 'config', 'secret.key')
    assert.equal(fs.readFileSync(key, 'utf8'), 'changed today')
  })

  it('needs reads for a restore, and the same set restores from a destination that allows them', async () => {
    const box = await light(tmp.path, `ao-restore-${n++}`)
    const dir = path.join(tmp.path, `dest-${n++}`)
    await run(box, appendOnly(dir))
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const restore = (dest: Dest) =>
      runRestore({
        root: box.root,
        context: { config: box.config, log: box.log },
        dest,
        contributors: [],
        log: box.log,
      })
    await assert.rejects(restore(appendOnly(dir)), /403 AccessDenied/)
    await assert.rejects(restore(createFsDest(dir)), /needs the backup contributor/)
    const result = await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest: createFsDest(dir),
      contributors: await box.contributors(),
      log: box.log,
    })
    assert.deepEqual(result.problems, [])
  })
})

describe('a rerun of the day', () => {
  it('moves latest.txt to the previous complete set, puts the incomplete marker, and never reads or deletes', async () => {
    const box = await light(tmp.path, `rerun-${n++}`, { segments: 2 })
    const dest = appendOnly(path.join(tmp.path, `dest-${n++}`))
    await run(box, dest)
    await run(box, dest, { day: 1 })
    const seen: string[] = []
    const watching: Dest = {
      ...dest,
      async putBytes(key, bytes, signal) {
        if (key === 'latest.txt' || key.endsWith('manifest.json'))
          seen.push(`${key}=${Buffer.from(bytes).toString().trim().slice(0, 30)}`)
        return dest.putBytes(key, bytes, signal)
      },
    }
    await run(box, watching, { day: 1, extra: [failing()] }).catch(() => undefined)
    assert.deepEqual(seen, ['latest.txt=2026-12-01', 'daily/2026-12-02/manifest.json={"format":1,"incomplete":true}'])
    assert.equal(fs.readFileSync(path.join(dest.location, 'latest.txt'), 'utf8'), '2026-12-01\n')
    assert.deepEqual(
      (await listSets(dest)).map((s) => [s.date, s.complete, s.latest]),
      [
        ['2026-12-01', true, true],
        ['2026-12-02', false, false],
      ],
    )
  })

  it('leaves latest.txt empty when the only set is rewritten and the run fails; restore says no backup completed', async () => {
    const box = await light(tmp.path, `empty-${n++}`, { segments: 2 })
    const dir = path.join(tmp.path, `dest-${n++}`)
    const dest = appendOnly(dir)
    await run(box, dest)
    await assert.rejects(run(box, dest, { extra: [failing()] }), /broken: the store is unreachable/)
    assert.equal(fs.readFileSync(path.join(dir, 'latest.txt'), 'utf8'), '')
    await assert.rejects(
      runRestore({
        root: box.root,
        context: { config: box.config, log: box.log },
        dest: createFsDest(dir),
        contributors: [],
        log: box.log,
      }),
      /holds no completed backup/,
    )
    await assert.rejects(
      runRestore({
        root: box.root,
        context: { config: box.config, log: box.log },
        dest: createFsDest(dir),
        contributors: [],
        set: '2026-12-01',
        log: box.log,
      }),
      /did not finish/,
    )
  })

  it('writes the incomplete marker before anything else, also on the first run of a day', async () => {
    const box = await light(tmp.path, `first-${n++}`, { segments: 1 })
    const base = createFsDest(path.join(tmp.path, `dest-${n++}`))
    const order: string[] = []
    const dest: Dest = {
      ...base,
      async putBytes(key, bytes, signal) {
        order.push(key)
        return base.putBytes(key, bytes, signal)
      },
      async putFile(key, file, size, signal) {
        order.push(key)
        return base.putFile(key, file, size, signal)
      },
    }
    await run(box, dest)
    assert.equal(order[0], 'daily/2026-12-01/manifest.json')
    assert.equal(order.at(-1), 'latest.txt')
    assert.equal(order.at(-2), 'daily/2026-12-01/manifest.json')
  })
})

describe('a manifest that lists no contributors', () => {
  it('is not a finished set: restore refuses it, whatever its size', async () => {
    const box = await light(tmp.path, `nolist-${n++}`, { segments: 1 })
    const dir = path.join(tmp.path, `dest-${n++}`)
    await run(box, createFsDest(dir))
    fs.writeFileSync(
      path.join(dir, 'daily', '2026-12-01', 'manifest.json'),
      JSON.stringify({ format: 1, date: '2026-12-01', skipped: [], contributors: [], note: 'x'.repeat(200) }),
    )
    await assert.rejects(
      runRestore({
        root: box.root,
        context: { config: box.config, log: box.log },
        dest: createFsDest(dir),
        contributors: [],
        log: box.log,
      }),
      /did not finish/,
    )
  })
})

describe('keep', () => {
  it('0 deletes nothing, however many sets there are', async () => {
    const box = await light(tmp.path, `keep0-${n++}`, { segments: 1 })
    const dest = appendOnly(path.join(tmp.path, `dest-${n++}`))
    for (let day = 0; day < 4; day++) await run(box, dest, { day, keep: 0 })
    assert.equal((await listSets(dest)).length, 4)
    assert.deepEqual(dest.calls, [])
  })

  it('above 0 with a destination that refuses deletes fails after latest.txt landed, naming the way out', async () => {
    const box = await light(tmp.path, `keep2-${n++}`, { segments: 1 })
    const dir = path.join(tmp.path, `dest-${n++}`)
    const dest = appendOnly(dir)
    await run(box, dest, { day: 0, keep: 2 })
    await run(box, dest, { day: 1, keep: 2 })
    await assert.rejects(
      run(box, dest, { day: 2, keep: 2 }),
      /the backup 2026-12-03 is complete, but the old sets could not be deleted: s3 DELETE: 403 AccessDenied\. .*keep = 0 and a lifecycle rule on daily\//,
    )
    assert.equal(fs.readFileSync(path.join(dir, 'latest.txt'), 'utf8'), '2026-12-03\n')
    assert.equal((await listSets(dest)).length, 3)
  })
})
