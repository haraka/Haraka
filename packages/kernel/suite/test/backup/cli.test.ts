import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { bigDatabase, cli, damageDatabase, light, tmpdir } from './support.ts'

const tmp = tmpdir('haraka-backup-cli-')
after(() => tmp.remove())
let n = 0

describe('haraka backup and haraka restore', () => {
  it('print their usage', async () => {
    for (const command of ['backup', 'restore']) {
      const r = await cli([command, '--help'])
      assert.equal(r.code, 0)
      assert.match(r.out, new RegExp(`^usage: haraka ${command} `))
    }
  })

  it('refuse a wrong number of destinations, and a backup with none', async () => {
    const box = await light(tmp.path, `usage-${n++}`, { segments: 2 })
    assert.equal((await cli(['backup', 'a', 'b', '-c', box.root])).code, 2)
    assert.equal((await cli(['restore', '-c', box.root])).code, 2)
    const none = await cli(['backup', '-c', box.root])
    assert.equal(none.code, 2)
    assert.match(none.err, /name a destination, or set backup\.ini \[backup\] dest/)
  })

  it('back up to the destination of backup.ini, list the sets, keep the newest, and restore', async () => {
    const box = await light(tmp.path, `run-${n++}`)
    const dest = path.join(tmp.path, `dest-${n++}`)
    fs.writeFileSync(path.join(box.root, 'config', 'backup.ini'), `[backup]\ndest=${dest}\nkeep=2\n`)
    const run = await cli(['backup', '-c', box.root])
    assert.equal(run.code, 0, run.err)
    assert.match(run.out, /^store-sqlite: 1 files, 0 shared$/m)
    assert.match(run.out, /^blob-pack: 0 files, \d+ shared$/m)
    assert.match(
      run.out,
      /^backup \d{4}-\d{2}-\d{2} to \S+: [\d,]+ bytes sent, \d+ shared files sent, 0 already there$/m,
    )
    const list = await cli(['backup', '--list', '-c', box.root])
    assert.match(list.out, /^\d{4}-\d{2}-\d{2} {2}complete {2}latest\n$/)
    fs.mkdirSync(path.join(dest, 'daily', '2019-01-01'))
    fs.writeFileSync(path.join(dest, 'daily', '2019-01-01', 'config.tgz'), 'tar')
    assert.match(
      (await cli(['backup', '--list', '-c', box.root])).out,
      /^2019-01-01 {2}no manifest \(unfinished, or not made by haraka backup\)\n\d{4}-\d{2}-\d{2} {2}complete {2}latest\n$/,
    )
    fs.rmSync(path.join(dest, 'daily', '2019-01-01'), { recursive: true })
    // two older sets on other days, then a run removes the oldest
    for (const day of ['2020-01-01', '2020-01-02']) {
      fs.cpSync(
        path.join(dest, 'daily', fs.readdirSync(path.join(dest, 'daily'))[0] as string),
        path.join(dest, 'daily', day),
        { recursive: true },
      )
    }
    const again = await cli(['backup', '-c', box.root])
    assert.match(again.out, /^removed old sets: 2020-01-01$/m)
    assert.equal(fs.readdirSync(path.join(dest, 'daily')).length, 2, 'keep = 2: today and the newest before it')

    const busy = await cli(['restore', dest, '-c', box.root])
    assert.equal(busy.code, 1)
    assert.match(busy.err, /^haraka restore: not restoring: .* not empty/)
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const bad = await cli(['restore', dest, '--set', '2020-01-01', '-c', box.root])
    assert.match(bad.err, /did not finish/)
    const worse = await cli(['restore', dest, '--set', 'yesterday', '-c', box.root])
    assert.match(worse.err, /not a set date/)
    const ok = await cli(['restore', dest, '-c', box.root])
    assert.equal(ok.code, 0, ok.err)
    assert.match(ok.out, /^restored \d{4}-\d{2}-\d{2} from \S+: OK$/m)
    assert.equal(fs.readFileSync(path.join(box.root, 'config', 'secret.key'), 'utf8'), 'hush')
  })

  it('fail before copying when a configured driver has no contributor; skip names it', async () => {
    const box = await light(tmp.path, `closed-${n++}`, {
      ini: '[main]\ndriver=postgres\nblob=pack\n[postgres]\nurl=postgres://x/y\n',
    })
    const dest = path.join(tmp.path, `dest-${n++}`)
    const r = await cli(['backup', dest, '-c', box.root])
    assert.equal(r.code, 1)
    assert.match(r.err, /^haraka backup: postgres has no backup contributor: install or enable one/)
    assert.equal(fs.existsSync(dest), false)
    fs.writeFileSync(path.join(box.root, 'config', 'backup.ini'), '[backup]\nskip=postgres\n')
    const skipped = await cli(['backup', dest, '-c', box.root])
    assert.equal(skipped.code, 0, skipped.err)
    assert.match(skipped.out, /^skipped, backed up another way: postgres$/m)
  })

  it('count a damaged restored database as a problem and exit 1; -c may name the config directory', async () => {
    const box = await light(tmp.path, `damaged-${n++}`, { segments: 1 })
    const dest = path.join(tmp.path, `dest-${n++}`)
    assert.equal((await cli(['backup', dest, '-c', path.join(box.root, 'config')])).code, 0)
    const copy = path.join(
      dest,
      'daily',
      fs.readdirSync(path.join(dest, 'daily'))[0] as string,
      'directory',
      'data',
      'directory.sqlite',
    )
    const bytes = fs.readFileSync(copy)
    bytes.fill(0xff, 4096, 8192)
    fs.writeFileSync(copy, bytes)
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const r = await cli(['restore', dest, '-c', path.join(box.root, 'config')])
    assert.equal(r.code, 1)
    assert.match(r.err, /^directory: data\/directory\.sqlite: /m)
    assert.match(r.out, /: 1 problems$/m)
  })

  it('exit 1 after a restore whose database fails its integrity check, with the files in place', async () => {
    const box = await light(tmp.path, `integrity-${n++}`, { segments: 1 })
    const dest = path.join(tmp.path, `dest-${n++}`)
    bigDatabase(path.join(box.dataDir, 'directory.sqlite'))
    assert.equal((await cli(['backup', dest, '-c', box.root])).code, 0)
    damageDatabase(
      path.join(
        dest,
        'daily',
        fs.readdirSync(path.join(dest, 'daily'))[0] as string,
        'directory',
        'data',
        'directory.sqlite',
      ),
    )
    for (const d of ['data', 'config', 'queue']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const r = await cli(['restore', dest, '-c', box.root])
    assert.equal(r.code, 1)
    assert.match(r.err, /^directory: data\/directory\.sqlite: row \d+ missing from index t_y$/m)
    assert.match(r.out, /: 1 problems$/m)
    assert.ok(fs.existsSync(path.join(box.dataDir, 'directory.sqlite')))
  })

  it('name an s3:// destination without a connection', async () => {
    const box = await light(tmp.path, `nos3-${n++}`, { segments: 1 })
    const r = await cli(['backup', 's3://bucket/x', '-c', box.root])
    assert.equal(r.code, 1)
    assert.match(r.err, /needs store\.ini \[s3\]/)
  })
})
