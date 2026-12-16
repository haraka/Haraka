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
  // the edit schedules haraka-config's reload; the child must not wait for it. The child calls its config watch itself:
  // a macOS event can come late or not at all, and then no reload is scheduled.
  const code = `
    import fs from 'node:fs'
    import { projectConfig } from ${JSON.stringify(connection)}
    const root = ${JSON.stringify(root)}
    const listeners = []
    const watch = fs.watch
    fs.watch = (...args) => {
      listeners.push(args.at(-1))
      return watch(...args)
    }
    projectConfig().module_config(root).get('x.ini', () => console.log('reloaded'))
    fs.writeFileSync(root + '/config/x.ini', '[main]\\nv=2\\n')
    if (listeners.length === 0) throw new Error('no config watch')
    for (const listener of listeners) listener('change', 'x.ini')
    console.log('done')
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
  let out = ''
  child.stdout.on('data', (d: Buffer) => {
    out += d
  })
  const exitCode = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(exitCode, 0)
  // a reload that held the process open would have run before it exited
  assert.equal(out, 'done\n')
})
