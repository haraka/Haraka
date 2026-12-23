import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { cli, light, tmpdir } from './support.ts'

const tmp = tmpdir('haraka-backup-plugin-')
after(() => tmp.remove())

const PLUGIN = `
import fs from 'node:fs'
import path from 'node:path'
import { backupContributorsExtensionPoint, definePlugin } from 'haraka'

// A store this plugin keeps in <root>/fake/rows.json; the config selects it as the mail store driver.
export default definePlugin({
  name: 'fake-store-backup',
  extends: ['haraka'],
  setup(env) {
    env.extensionPoint(backupContributorsExtensionPoint).add({
      name: 'fake-store',
      version: 1,
      phase: 'database',
      covers: ['store.driver:fake'],
      targets: async (ctx) => [path.join(ctx.root, 'fake')],
      async backup(ctx, sink) {
        await sink.file('rows.json', path.join(ctx.root, 'fake', 'rows.json'))
      },
      async restore(ctx, source) {
        await source.readFile('rows.json', path.join(ctx.root, 'fake', 'rows.json'))
      },
      verify: async () => [],
    })
  },
})
`

describe('a plugin that adds a backup contributor', () => {
  it('is used by the command line: it covers its driver, and a restore needs it', async () => {
    const box = await light(tmp.path, 'p', {
      segments: 1,
      ini: '[main]\ndriver=fake\nblob=pack\n[pack]\ndir=data/blobs-pack\n',
    })
    fs.mkdirSync(path.join(box.root, 'fake'))
    fs.writeFileSync(path.join(box.root, 'fake', 'rows.json'), '{"rows":3}')
    fs.mkdirSync(path.join(box.root, 'plugins'))
    fs.writeFileSync(path.join(box.root, 'plugins', 'fake-store-backup.mjs'), PLUGIN)
    const dest = path.join(tmp.path, 'dest')

    const without = await cli(['backup', dest, '-c', box.root])
    assert.equal(without.code, 1)
    assert.match(without.err, /fake has no backup contributor/)

    fs.writeFileSync(path.join(box.root, 'config', 'plugins'), 'fake-store-backup\n')
    const run = await cli(['backup', dest, '-c', box.root])
    assert.equal(run.code, 0, run.err)
    assert.match(run.out, /^fake-store: 1 files, 0 shared$/m)

    // a lost disk: the restore reads the plugins from the config of the set, as the install's own is gone
    for (const d of ['fake', 'data', 'queue', 'config']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const restored = await cli(['restore', dest, '-c', box.root])
    assert.equal(restored.code, 0, restored.err)
    assert.equal(fs.readFileSync(path.join(box.root, 'fake', 'rows.json'), 'utf8'), '{"rows":3}')

    fs.rmSync(path.join(box.root, 'plugins'), { recursive: true })
    for (const d of ['fake', 'data', 'queue', 'config']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const gone = await cli(['restore', dest, '-c', box.root])
    assert.equal(gone.code, 1)
    assert.match(
      gone.err,
      /needs the backup contributor fake-store, which is not installed; it probably comes from a plugin in the set's config\/plugins that could not be loaded \(fake-store-backup\): install it/,
    )
    assert.equal(gone.err.match(/plugin fake-store-backup is skipped/g)?.length, 1, 'one warning')
  })

  it('carries on past a plugin that is not installed and adds nothing: one warning, in a backup and in a restore', async () => {
    const box = await light(tmp.path, 'q', { segments: 1 })
    fs.writeFileSync(path.join(box.root, 'config', 'plugins'), '# jitsi has no contributor\nnot-installed-plugin\n')
    const dest = path.join(tmp.path, 'dest-q')
    const run = await cli(['backup', dest, '-c', box.root])
    assert.equal(run.code, 0, run.err)
    assert.equal(run.err.match(/plugin not-installed-plugin is skipped/g)?.length, 1)

    for (const d of ['data', 'queue', 'config']) fs.rmSync(path.join(box.root, d), { recursive: true })
    const restored = await cli(['restore', dest, '-c', box.root])
    assert.equal(restored.code, 0, restored.err)
    assert.equal(restored.err.match(/plugin not-installed-plugin is skipped/g)?.length, 1)
    assert.match(restored.out, /: OK$/m)
    assert.equal(fs.readFileSync(path.join(box.root, 'config', 'secret.key'), 'utf8'), 'hush')
  })

  it('lists the sets of a destination without loading any plugin', async () => {
    const box = await light(tmp.path, 'r', { segments: 1 })
    fs.writeFileSync(path.join(box.root, 'config', 'plugins'), 'not-installed-plugin\n')
    const dest = path.join(tmp.path, 'dest-r')
    fs.mkdirSync(path.join(dest, 'daily', '2026-01-01'), { recursive: true })
    fs.writeFileSync(path.join(dest, 'daily', '2026-01-01', 'config.tgz'), 'tar')
    const list = await cli(['backup', '--list', dest, '-c', box.root])
    assert.deepEqual(
      { code: list.code, out: list.out, err: list.err },
      { code: 0, out: '2026-01-01  no manifest (unfinished, or not made by haraka backup)\n', err: '' },
    )
  })
})
