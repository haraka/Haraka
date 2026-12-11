import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { it } from 'node:test'

const connection = pathToFileURL(path.join(import.meta.dirname, '..', '..', 'src', 'v3', 'connection.ts')).href

it('a process exits once its work is done while a changed v3 config waits to reload', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-v4-config-exit-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'config'))
  fs.writeFileSync(path.join(root, 'config', 'x.ini'), '[main]\nv=1\n')
  // the edit schedules haraka-config's reload; the child must not wait for it
  const code = `
    import fs from 'node:fs'
    import { projectConfig } from ${JSON.stringify(connection)}
    const root = ${JSON.stringify(root)}
    projectConfig().module_config(root).get('x.ini', () => {})
    fs.writeFileSync(root + '/config/x.ini', '[main]\\nv=2\\n')
    await new Promise((r) => setTimeout(r, 500))
    console.log('done')
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
  let doneAt = 0
  child.stdout.on('data', (d: Buffer) => {
    if (d.includes('done')) doneAt = Date.now()
  })
  const exitCode = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(exitCode, 0)
  assert.ok(doneAt > 0)
  assert.ok(Date.now() - doneAt < 2000, `exited ${Date.now() - doneAt} ms after its work`)
})
