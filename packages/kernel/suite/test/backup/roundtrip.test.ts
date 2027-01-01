import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { cli, install, type Install, populate, snapshot, start, tmpdir } from './support.ts'

const tmp = tmpdir('haraka-backup-rt-')
after(() => tmp.remove())

/** Removes what a lost disk would: data, config, queue and the retention archive. */
function wipe(root: string) {
  for (const d of ['data', 'config', 'queue', 'archive'])
    fs.rmSync(path.join(root, d), { recursive: true, force: true })
}

for (const blob of ['pack', 'fs'] as const) {
  describe(`backup and restore round trip (blob = ${blob})`, () => {
    let box: Install
    let dest: string
    before(async () => {
      box = await install(tmp.path, `rt-${blob}`, { blob })
      await populate(box.server)
      dest = path.join(tmp.path, `dest-${blob}`)
    })
    after(() => box?.stop())

    it('backs up a running server, restores into empty directories and verifies', async () => {
      const before = await snapshot(box.server)
      assert.ok(Object.keys(before).length >= 14, JSON.stringify(Object.keys(before)))
      assert.match(before['alice flags INBOX 1'] as string, /\$label\.alice/)
      assert.match(before['alice settings /private/vendor/haraka/jmap/webmailsettings/singleton'] as string, /"teal"/)
      const run = await cli(['backup', dest, '-c', box.root])
      assert.equal(run.code, 0, run.err)
      assert.match(run.out, /^backup \d{4}-\d{2}-\d{2} to /m)
      assert.match(fs.readFileSync(path.join(dest, 'latest.txt'), 'utf8'), /^\d{4}-\d{2}-\d{2}\n$/)
      await box.stop()
      wipe(box.root)

      const restored = await cli(['restore', dest, '-c', box.root])
      assert.equal(restored.code, 0, restored.err)
      assert.match(restored.out, /: OK\n$/)
      box = await start(box.root)
      assert.deepEqual(await snapshot(box.server), before)
      const verify = await cli(['store', 'verify', '-c', box.root])
      assert.equal(verify.code, 0, verify.err)
      assert.match(verify.out, /accounts: OK\n$/)
    })
  })
}
