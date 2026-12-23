import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import type { BackupContributor } from 'haraka/backup'
import { withoutCoverage } from '../../../../../conformance/lib/spawn.ts'
import { createFsDest, type Dest } from '../../src/backup/dest.ts'
import { BackupError, listSets, runBackup, runRestore } from '../../src/backup/engine.ts'
import { configuredDrivers } from '../../src/backup/drivers.ts'
import { bigDatabase, damageDatabase, light, type Light, sha, tmpdir, tree } from './support.ts'

const tmp = tmpdir('haraka-backup-engine-')
after(() => tmp.remove())

const DAY = 86_400_000
const T0 = Date.UTC(2026, 11, 1, 3)
let counter = 0
const fresh = (name: string) => `${name}-${counter++}`

async function backup(
  box: Light,
  dest: string,
  o: {
    day?: number
    keep?: number | null
    extra?: BackupContributor[]
    skip?: string[]
    drivers?: readonly string[]
  } = {},
) {
  return runBackup({
    root: box.root,
    context: { config: box.config, log: box.log },
    dest: createFsDest(dest),
    contributors: await box.contributors(o.extra),
    drivers: o.drivers ?? (await configuredDrivers(box.config)),
    skip: o.skip ?? [],
    keep: o.keep === undefined ? null : o.keep,
    now: () => T0 + (o.day ?? 0) * DAY,
    log: box.log,
  })
}

const keysOf = (dir: string) => Object.keys(tree(dir)).sort()

/** A third-party store: one JSON file per name, kept under `<root>/fake`. */
function fake(name: string, phase: BackupContributor['phase'], calls: string[], fail = false): BackupContributor {
  const file = (root: string) => path.join(root, 'fake', `${name}.json`)
  return {
    name,
    version: 3,
    phase,
    covers: [`fake.store:${name}`],
    targets: async (ctx) => [path.join(ctx.root, 'fake')],
    async backup(ctx, sink) {
      calls.push(`backup ${name}`)
      if (fail) throw new Error('the fake store is unreachable')
      const staged = path.join(sink.scratch, `${name}.json`)
      fs.writeFileSync(staged, fs.readFileSync(file(ctx.root)))
      await sink.file(`${name}.json`, staged)
      sink.note('rows', 2)
    },
    async restore(ctx, source) {
      calls.push(`restore ${name}`)
      await source.readFile(`${name}.json`, file(ctx.root))
    },
    async verify(ctx) {
      return JSON.parse(fs.readFileSync(file(ctx.root), 'utf8')).ok === true ? [] : ['the fake store is damaged']
    },
  }
}

function seedFakes(root: string, names: string[]) {
  fs.mkdirSync(path.join(root, 'fake'), { recursive: true })
  for (const n of names) fs.writeFileSync(path.join(root, 'fake', `${n}.json`), JSON.stringify({ ok: true, n }))
}

const rows = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db
      .prepare('SELECT x FROM t ORDER BY x')
      .all()
      .map((r) => Number(r.x))
  } finally {
    db.close()
  }
}

describe('backup layout and incremental runs', () => {
  it('writes the set, shares segments and sends no old segment twice', async () => {
    const box = await light(tmp.path, fresh('inc'))
    const dest = path.join(tmp.path, fresh('dest'))
    const first = await backup(box, dest)
    assert.ok(first.sharedCopied >= 3, 'the pack has several segments')
    const second = await backup(box, dest)
    assert.equal(second.sharedCopied, 0, 'a rerun of the day sends no old segment either')
    const again = await backup(box, dest, { day: 1 })
    assert.equal(again.sharedCopied, 0)
    assert.equal(again.sharedSkipped, first.sharedCopied)
    const keys = keysOf(dest)
    assert.ok(keys.some((k) => /^blobs-pack\/segments\/\d{10}\.seg$/.test(k)))
    assert.ok(!keys.some((k) => k.includes('index.sqlite')), 'the pack index is rebuilt, not copied')
    assert.ok(!keys.some((k) => k.includes('search')), 'the search index is rebuilt, not copied')
    assert.ok(keys.includes('daily/2026-12-01/manifest.json') && keys.includes('daily/2026-12-02/manifest.json'))
    assert.ok(keys.includes('daily/2026-12-02/data-files/data/booking.key'))
    assert.ok(keys.includes('daily/2026-12-02/config/config/secret.key'))
    assert.ok(keys.includes('daily/2026-12-02/queue/queue/q1'))
    assert.equal(fs.readFileSync(path.join(dest, 'latest.txt'), 'utf8'), '2026-12-02\n')
  })

  it('sends again the segment a store process is still appending to', async () => {
    const box = await light(tmp.path, fresh('grow'), { segments: 5 })
    const dest = path.join(tmp.path, fresh('dest'))
    await backup(box, dest)
    const segments = path.join(box.dataDir, 'blobs-pack', 'segments')
    const last = fs.readdirSync(segments).sort().at(-1) as string
    fs.appendFileSync(path.join(segments, last), Buffer.alloc(10))
    const next = await backup(box, dest, { day: 1 })
    assert.equal(next.sharedCopied, 1)
    assert.equal(
      fs.statSync(path.join(dest, 'blobs-pack', 'segments', last)).size,
      fs.statSync(path.join(segments, last)).size,
    )
  })

  it('creates directories 0700 and files 0600', async () => {
    const box = await light(tmp.path, fresh('modes'), { segments: 3 })
    const dest = path.join(tmp.path, fresh('dest'))
    await backup(box, dest)
    const modes = new Set<string>()
    const walk = (at: string) => {
      for (const e of fs.readdirSync(at, { withFileTypes: true })) {
        const full = path.join(at, e.name)
        modes.add(`${e.isDirectory() ? 'dir' : 'file'} ${(fs.statSync(full).mode & 0o777).toString(8)}`)
        if (e.isDirectory()) walk(full)
      }
    }
    walk(dest)
    assert.deepEqual([...modes].sort(), ['dir 700', 'file 600'])
    assert.equal(fs.statSync(dest).mode & 0o777, 0o700)
  })
})

describe('restore', () => {
  it('rebuilds the install: databases, blobs (the pack index is rebuilt), queue, config and keys', async () => {
    const box = await light(tmp.path, fresh('rs'))
    const dest = path.join(tmp.path, fresh('dest'))
    await backup(box, dest)
    const before = tree(box.root, (rel) => /sqlite|search|tmp|\.backup-lock/.test(rel))
    const mailRows = rows(path.join(box.dataDir, 'accounts', 'ab', '616c696365.sqlite'))
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const result = await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest: createFsDest(dest),
      contributors: await box.contributors(),
      log: box.log,
    })
    assert.deepEqual(result.problems, [])
    assert.deepEqual(
      tree(box.root, (rel) => /sqlite|search|tmp|\.backup-lock/.test(rel)),
      before,
    )
    assert.deepEqual(rows(path.join(box.dataDir, 'accounts', 'ab', '616c696365.sqlite')), mailRows)
    assert.ok(fs.existsSync(path.join(box.dataDir, 'blobs-pack', 'index.sqlite')), 'the index was rebuilt')
  })

  it('refuses a target that is not empty and changes nothing', async () => {
    const box = await light(tmp.path, fresh('busy'), { segments: 3 })
    const dest = path.join(tmp.path, fresh('dest'))
    await backup(box, dest)
    const before = tree(box.root)
    await assert.rejects(
      runRestore({
        root: box.root,
        context: { config: box.config, log: box.log },
        dest: createFsDest(dest),
        contributors: await box.contributors(),
        log: box.log,
      }),
      (err: Error) => err instanceof BackupError && /not restoring: .*not empty|are not empty/.test(err.message),
    )
    assert.deepEqual(tree(box.root), before)
  })

  it('restores the named set, not the latest', async () => {
    const box = await light(tmp.path, fresh('named'), { segments: 3 })
    const dest = path.join(tmp.path, fresh('dest'))
    await backup(box, dest)
    fs.writeFileSync(path.join(box.root, 'config', 'secret.key'), 'changed')
    await backup(box, dest, { day: 1 })
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest: createFsDest(dest),
      contributors: await box.contributors(),
      set: '2026-12-01',
      log: box.log,
    })
    assert.equal(fs.readFileSync(path.join(box.root, 'config', 'secret.key'), 'utf8'), 'hush')
  })
})

describe('a run that fails halfway', () => {
  it('leaves no latest.txt and no manifest, and restore ignores the half set', async () => {
    const box = await light(tmp.path, fresh('half'), { segments: 3 })
    const dest = path.join(tmp.path, fresh('dest'))
    seedFakes(box.root, ['wal'])
    await assert.rejects(
      backup(box, dest, { extra: [fake('wal', 'file', [], true)] }),
      /wal: the fake store is unreachable/,
    )
    assert.equal(fs.existsSync(path.join(dest, 'latest.txt')), false)
    assert.deepEqual(await listSets(createFsDest(dest)), [{ date: '2026-12-01', complete: false, latest: false }])
    assert.ok(
      keysOf(dest).some((k) => k.startsWith('daily/2026-12-01/store-sqlite/')),
      'the databases had landed',
    )
    const restore = (set?: string) =>
      runRestore({
        root: path.join(tmp.path, fresh('empty')),
        context: { config: box.config, log: box.log },
        dest: createFsDest(dest),
        contributors: [],
        ...(set ? { set } : {}),
        log: box.log,
      })
    await assert.rejects(restore(), /no completed backup/)
    await assert.rejects(restore('2026-12-01'), /did not finish/)
  })

  it('keeps latest.txt on the last complete set, and a rerun of the day never leaves latest naming a half set', async () => {
    const box = await light(tmp.path, fresh('half2'), { segments: 3 })
    const dest = path.join(tmp.path, fresh('dest'))
    seedFakes(box.root, ['wal'])
    await backup(box, dest, { extra: [fake('wal', 'file', [])] })
    await assert.rejects(backup(box, dest, { day: 1, extra: [fake('wal', 'file', [], true)] }))
    assert.equal(fs.readFileSync(path.join(dest, 'latest.txt'), 'utf8'), '2026-12-01\n')
    await assert.rejects(backup(box, dest, { day: 0, extra: [fake('wal', 'file', [], true)] }))
    assert.equal(
      fs.readFileSync(path.join(dest, 'latest.txt'), 'utf8'),
      '',
      'the only set was being replaced: none is latest',
    )
    assert.deepEqual(
      (await listSets(createFsDest(dest))).map((s) => [s.date, s.complete, s.latest]),
      [
        ['2026-12-01', false, false],
        ['2026-12-02', false, false],
      ],
    )
  })
})

describe('what the config selects', () => {
  it('lists the drivers of every running service, and leaves out memory stores', async () => {
    const box = await light(tmp.path, fresh('drivers'), { segments: 1 })
    const config = path.join(box.root, 'config')
    fs.writeFileSync(path.join(config, 'services'), 'smtp\nauth\nstore\nlists\nsuppression\nbulk-inject\n')
    fs.writeFileSync(path.join(config, 'auth.ini'), '[directory]\nbackend=postgres\nurl=postgres://x/y\n')
    fs.writeFileSync(path.join(config, 'lists.ini'), '[store]\nbackend=postgres\nurl=postgres://x/y\n')
    fs.writeFileSync(path.join(config, 'queue.ini'), '[main]\nstore=postgres\n[postgres]\nurl=postgres://x/y\n')
    fs.writeFileSync(path.join(config, 'bulk-inject.ini'), '[store]\nbackend=postgres\nurl=postgres://x/y\n')
    assert.deepEqual(await configuredDrivers(box.config), [
      'store.driver:sqlite',
      'store.blob:pack',
      'directory:postgres',
      'lists:postgres',
      'queue:postgres',
      'suppression:postgres',
      'bulk-inject:postgres',
    ])
    fs.writeFileSync(path.join(config, 'store.ini'), '[main]\ndriver=memory\nblob=memory\n')
    assert.ok(!(await configuredDrivers(box.config)).some((d) => d.startsWith('store.')))
  })
})

describe('what a contributor may write', () => {
  it('only names that stay inside its part of the set, and areas of one segment', async () => {
    const box = await light(tmp.path, fresh('names'), { segments: 1 })
    const dest = path.join(tmp.path, fresh('dest'))
    const file = path.join(box.root, 'config', 'secret.key')
    const bad = (name: string, run: BackupContributor['backup']): BackupContributor => ({
      ...fake(name, 'file', []),
      backup: run,
    })
    await assert.rejects(
      backup(box, dest, { extra: [bad('up', (_c, sink) => sink.file('../x', file))] }),
      /invalid backup name/,
    )
    await assert.rejects(
      backup(box, dest, { extra: [bad('abs', (_c, sink) => sink.file('/x', file))] }),
      /invalid backup name/,
    )
    await assert.rejects(
      backup(box, dest, { extra: [bad('area', async (_c, sink) => void (await sink.shared('a/b', 'x', file)))] }),
      /invalid backup area/,
    )
  })
})

describe('what a restore reads', () => {
  it('rejects a name the set lacks and an object that is not the size recorded, and ignores strays in daily/', async () => {
    const box = await light(tmp.path, fresh('reads'), { segments: 2 })
    const dest = path.join(tmp.path, fresh('dest'))
    seedFakes(box.root, ['x'])
    await backup(box, dest, { extra: [fake('x', 'file', [])] })
    fs.mkdirSync(path.join(dest, 'daily', 'stray'))
    fs.writeFileSync(path.join(dest, 'daily', 'stray', 'file'), 'x')
    assert.deepEqual(
      (await listSets(createFsDest(dest))).map((s) => s.date),
      ['2026-12-01'],
    )
    const reading = (
      read: (source: Parameters<BackupContributor['restore']>[1]) => Promise<void>,
    ): BackupContributor => ({
      ...fake('x', 'file', []),
      restore: (_ctx, source) => read(source),
    })
    const restore = async (c: BackupContributor) => {
      for (const d of ['data', 'config', 'queue', 'fake'])
        fs.rmSync(path.join(box.root, d), { recursive: true, force: true })
      return runRestore({
        root: box.root,
        context: { config: box.config, log: box.log },
        dest: createFsDest(dest),
        contributors: await box.contributors([c]),
        log: box.log,
      })
    }
    const target = path.join(tmp.path, fresh('target'))
    await assert.rejects(restore(reading((s) => s.readFile('nope.json', target))), /x has no file nope\.json/)
    await assert.rejects(
      restore(reading((s) => s.readShared('blobs-pack', 'nope', target))),
      /x has no shared file blobs-pack\/nope/,
    )
    fs.writeFileSync(path.join(dest, 'daily', '2026-12-01', 'x', 'x.json'), 'short')
    await assert.rejects(restore(fake('x', 'file', [])), /x\/x\.json: 5 bytes, expected \d+/)
    const [segment] = [...(await createFsDest(dest).list('blobs-pack/')).keys()]
    fs.writeFileSync(path.join(dest, segment as string), 'short')
    await assert.rejects(
      restore(reading((s) => s.readShared('blobs-pack', (segment as string).slice('blobs-pack/'.length), target))),
      /: 5 bytes, expected \d+/,
    )
  })
})

describe('a database whose pages are damaged', () => {
  it('fails the backup with the file named, and latest.txt stays on the last good set', async () => {
    const box = await light(tmp.path, fresh('dmg-source'), { segments: 1 })
    const dest = path.join(tmp.path, fresh('dest'))
    const file = path.join(box.dataDir, 'directory.sqlite')
    bigDatabase(file)
    await backup(box, dest)
    damageDatabase(file)
    await assert.rejects(
      backup(box, dest, { day: 1 }),
      (err: Error) =>
        err.message.startsWith('directory: the copy of ') && err.message.includes(`${file} is damaged: row `),
    )
    assert.equal(fs.readFileSync(path.join(dest, 'latest.txt'), 'utf8'), '2026-12-01\n')
    assert.deepEqual(await listSets(createFsDest(dest)), [
      { date: '2026-12-01', complete: true, latest: true },
      { date: '2026-12-02', complete: false, latest: false },
    ])
  })

  it('is reported by a restore, which leaves the restored files in place and returns the problem', async () => {
    const box = await light(tmp.path, fresh('dmg-copy'), { segments: 1 })
    const dest = path.join(tmp.path, fresh('dest'))
    bigDatabase(path.join(box.dataDir, 'directory.sqlite'))
    await backup(box, dest)
    damageDatabase(path.join(dest, 'daily', '2026-12-01', 'directory', 'data', 'directory.sqlite'))
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const result = await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest: createFsDest(dest),
      contributors: await box.contributors(),
      log: box.log,
    })
    assert.equal(result.problems.length, 1)
    assert.match(result.problems[0] as string, /^directory: data\/directory\.sqlite: row \d+ missing from index t_y$/)
    assert.ok(fs.existsSync(path.join(box.dataDir, 'directory.sqlite')))
    assert.ok(fs.existsSync(path.join(box.dataDir, 'booking.key')), 'everything else was restored')
  })
})

describe('what the destination holds', () => {
  it('refuses a destination inside a directory that is backed up', async () => {
    const box = await light(tmp.path, fresh('inside'), { segments: 2 })
    await assert.rejects(backup(box, path.join(box.dataDir, 'backups')), /inside .*data, which is backed up/)
  })

  it('fails the run when an object arrives at another size than it was sent', async () => {
    const box = await light(tmp.path, fresh('size'), { segments: 2 })
    const base = createFsDest(path.join(tmp.path, fresh('dest')))
    const dest: Dest = {
      ...base,
      async putFile(key, file, size, signal) {
        await base.putFile(key, file, size, signal)
        if (key.endsWith('secret.key')) await base.putBytes(key, Buffer.from('cut'))
      },
    }
    await assert.rejects(
      runBackup({
        root: box.root,
        context: { config: box.config, log: box.log },
        dest,
        contributors: await box.contributors(),
        drivers: [],
        skip: [],
        keep: null,
        log: box.log,
      }),
      /does not hold what was sent: .*secret\.key: 3 bytes at the destination, 4 sent/,
    )
    assert.equal(fs.existsSync(path.join(base.location, 'latest.txt')), false)
  })

  it('reports a restored database that is damaged', async () => {
    const box = await light(tmp.path, fresh('damaged'), { segments: 2 })
    const dest = path.join(tmp.path, fresh('dest'))
    await backup(box, dest)
    const copy = path.join(dest, 'daily', '2026-12-01', 'directory', 'data', 'directory.sqlite')
    const bytes = fs.readFileSync(copy)
    bytes.fill(0xff, 4096, 8192)
    fs.writeFileSync(copy, bytes)
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const result = await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest: createFsDest(dest),
      contributors: await box.contributors(),
      log: box.log,
    })
    assert.match(result.problems.join('\n'), /^directory: data\/directory\.sqlite: /)
  })
})

describe('retention', () => {
  it('deletes the old daily sets and nothing else', async () => {
    const box = await light(tmp.path, fresh('keep'))
    const dest = path.join(tmp.path, fresh('dest'))
    for (let day = 0; day < 5; day++) await backup(box, dest, { day, keep: 3 })
    const sets = await listSets(createFsDest(dest))
    assert.deepEqual(
      sets.map((s) => s.date),
      ['2026-12-03', '2026-12-04', '2026-12-05'],
    )
    assert.equal(sets.at(-1)?.latest, true)
    const keys = keysOf(dest)
    assert.ok(keys.filter((k) => k.startsWith('blobs-pack/')).length >= 3, 'segments are never deleted')
    assert.ok(keys.includes('latest.txt'))
    assert.deepEqual(
      [...new Set(keys.filter((k) => k.startsWith('daily/')).map((k) => k.split('/')[1]))],
      ['2026-12-03', '2026-12-04', '2026-12-05'],
    )
  })

  it('also removes an incomplete set older than the oldest one kept, and keep = 1 keeps today', async () => {
    const box = await light(tmp.path, fresh('keep1'), { segments: 3 })
    const dest = path.join(tmp.path, fresh('dest'))
    seedFakes(box.root, ['wal'])
    await assert.rejects(backup(box, dest, { extra: [fake('wal', 'file', [], true)] }))
    await backup(box, dest, { day: 1, keep: 1, extra: [fake('wal', 'file', [])] })
    assert.deepEqual(
      (await listSets(createFsDest(dest))).map((s) => s.date),
      ['2026-12-02'],
    )
  })
})

describe('a database written during the backup', () => {
  it('is copied as one consistent snapshot that holds what was committed before it began', async () => {
    const box = await light(tmp.path, fresh('live'), { segments: 2 })
    const file = path.join(box.dataDir, 'directory.sqlite')
    const db = new DatabaseSync(file)
    db.exec(
      'PRAGMA wal_autocheckpoint=0; CREATE TABLE a(n INTEGER); CREATE TABLE b(n INTEGER); INSERT INTO a VALUES (0); INSERT INTO b VALUES (0)',
    )
    db.exec('CREATE TABLE ballast(x BLOB); INSERT INTO ballast VALUES (zeroblob(30000000))')
    db.exec('INSERT INTO a VALUES (-1); INSERT INTO b VALUES (-1)')
    db.close()
    const writer = fork(path.join(import.meta.dirname, 'writer.ts'), [file], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: withoutCoverage(process.env),
    })
    await new Promise((resolve) => writer.once('message', resolve))
    const dest = path.join(tmp.path, fresh('dest'))
    const total = () => {
      const r = new DatabaseSync(file, { readOnly: true })
      try {
        return Number((r.prepare('SELECT count(*) c FROM a').get() as { c: number }).c)
      } finally {
        r.close()
      }
    }
    const before = total()
    await backup(box, dest)
    const during = total()
    writer.kill('SIGKILL')
    assert.ok(during > before, 'the writer kept committing while the backup ran')
    const copy = new DatabaseSync(path.join(dest, 'daily', '2026-12-01', 'directory', 'data', 'directory.sqlite'), {
      readOnly: true,
    })
    try {
      assert.deepEqual(
        copy
          .prepare('PRAGMA integrity_check')
          .all()
          .map((r) => r.integrity_check),
        ['ok'],
      )
      const a = copy.prepare('SELECT count(*) c, sum(n) s FROM a').get() as { c: number; s: number }
      const b = copy.prepare('SELECT count(*) c, sum(n) s FROM b').get() as { c: number; s: number }
      assert.deepEqual(a, b, 'both tables of every transaction, or neither')
      assert.ok(a.c >= before, 'everything committed before the backup began is in the copy')
      assert.equal(copy.prepare('SELECT count(*) c FROM a WHERE n = -1').get()?.c, 1)
    } finally {
      copy.close()
    }
  })
})

describe('drivers and contributors', () => {
  it('fails before copying anything when a configured driver has no contributor, and a skip allows it', async () => {
    const box = await light(tmp.path, fresh('closed'), {
      ini: '[main]\ndriver=postgres\nblob=pack\n[postgres]\nurl=postgres://x/y\n',
    })
    const dest = path.join(tmp.path, fresh('dest'))
    assert.deepEqual(await configuredDrivers(box.config), ['store.driver:postgres', 'store.blob:pack', 'queue:fs'])
    await assert.rejects(
      backup(box, dest),
      /postgres has no backup contributor: install or enable one, or back it up yourself and set \[backup\] skip = postgres/,
    )
    assert.equal(fs.existsSync(dest), false, 'nothing was copied')
    const done = await backup(box, dest, { skip: ['postgres'] })
    assert.deepEqual(done.skipped, ['postgres'])
    const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'daily', '2026-12-01', 'manifest.json'), 'utf8'))
    assert.deepEqual(manifest.skipped, ['postgres'])
  })

  it('runs a contributor a plugin adds in phase order, records it, prunes it, and restores it', async () => {
    const box = await light(tmp.path, fresh('fake'), { segments: 3 })
    const dest = path.join(tmp.path, fresh('dest'))
    const calls: string[] = []
    seedFakes(box.root, ['late', 'early', 'middle'])
    const extra = [fake('late', 'file', calls), fake('early', 'database', calls), fake('middle', 'blob', calls)]
    await backup(box, dest, { extra, keep: 1, drivers: ['fake.store:late'] })
    assert.deepEqual(calls, ['backup early', 'backup middle', 'backup late'])
    const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'daily', '2026-12-01', 'manifest.json'), 'utf8'))
    const entry = manifest.contributors.find((c: { name: string }) => c.name === 'early')
    assert.deepEqual([entry.version, entry.phase, entry.notes, entry.files.length], [3, 'database', { rows: 2 }, 1])
    const order = manifest.contributors.map((c: { name: string }) => c.name)
    assert.ok(order.indexOf('early') < order.indexOf('middle') && order.indexOf('middle') < order.indexOf('late'))
    assert.ok(
      order.indexOf('store-sqlite') < order.indexOf('blob-pack') &&
        order.indexOf('blob-pack') < order.indexOf('config'),
    )
    await backup(box, dest, { day: 1, extra, keep: 1 })
    assert.ok(!keysOf(dest).some((k) => k.startsWith('daily/2026-12-01/')), 'its objects went with the old set')
    calls.length = 0
    for (const d of ['data', 'config', 'queue', 'fake']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const restored = await runRestore({
      root: box.root,
      context: { config: box.config, log: box.log },
      dest: createFsDest(dest),
      contributors: await box.contributors(extra),
      log: box.log,
    })
    assert.deepEqual(restored.problems, [])
    assert.deepEqual(calls, ['restore early', 'restore middle', 'restore late'])
    assert.equal(JSON.parse(fs.readFileSync(path.join(box.root, 'fake', 'late.json'), 'utf8')).n, 'late')
  })

  it('fails the restore when a contributor of the set is not installed or is older, and reports a damaged restore', async () => {
    const box = await light(tmp.path, fresh('gone'), { segments: 2 })
    const dest = path.join(tmp.path, fresh('dest'))
    seedFakes(box.root, ['x'])
    await backup(box, dest, { extra: [fake('x', 'file', [])] })
    for (const d of ['data', 'config', 'queue', 'fake']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const run = (extra: BackupContributor[]) =>
      box.contributors(extra).then((contributors) =>
        runRestore({
          root: box.root,
          context: { config: box.config, log: box.log },
          dest: createFsDest(dest),
          contributors,
          log: box.log,
        }),
      )
    await assert.rejects(run([]), /needs the backup contributor x, which is not installed/)
    await assert.rejects(run([{ ...fake('x', 'file', []), version: 2 }]), /version 3; this install has version 2/)
    const damaged = { ...fake('x', 'file', []), verify: async () => ['it is damaged'] }
    assert.deepEqual((await run([damaged])).problems, ['x: it is damaged'])
  })

  it('names the contributor in a failure and rejects a duplicate name', async () => {
    const box = await light(tmp.path, fresh('dup'), { segments: 2 })
    await assert.rejects(box.contributors([fake('config', 'file', [])]), /already registered/)
  })
})

it('sha helper is stable', () => assert.equal(sha(Buffer.from('a')).length, 64))
