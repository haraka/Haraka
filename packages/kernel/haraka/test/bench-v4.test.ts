import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { instances } from '../../../../bench/lib/v3.ts'
import { v4Port, v4Target, writeV4Instance } from '../../../../bench/lib/v4.ts'
import { setupV4 } from '../../../../bench/v4-setup.ts'
import { run } from '../../../../bench/v4-run.ts'

const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')

describe('bench v4 target (05 §8.4)', () => {
  it('writes an instance per v3 plugin set with the same plugin files, and prepares the server command', () => {
    fs.mkdirSync(work, { recursive: true })
    const root = fs.mkdtempSync(path.join(work, 'bench-v4-'))
    const modules = path.join(root, 'v3modules')
    fs.mkdirSync(path.join(modules, 'Haraka', 'plugins'), { recursive: true })
    fs.writeFileSync(path.join(modules, 'Haraka', 'plugins', 'rcpt_to.in_host_list.js'), '// v3\n')
    fs.writeFileSync(path.join(modules, 'Haraka', 'plugins', 'rcpt_to.host_list_base.js'), '// v3\n')
    const tls = instances.find((i) => i.name === 'tls') as (typeof instances)[number]
    const dir = writeV4Instance(tls, root, modules)
    assert.equal(writeV4Instance(tls, root, modules), dir)
    const cfg = (f: string) => fs.readFileSync(path.join(dir, 'config', f), 'utf8')
    assert.doesNotMatch(cfg('plugins'), /^tls$/m)
    assert.match(cfg('plugins'), /rcpt_to\.in_host_list/)
    assert.match(cfg('smtp.ini'), new RegExp(`port=${v4Port(tls)}\\ntls=starttls`))
    assert.ok(fs.existsSync(path.join(dir, 'config', 'tls_cert.pem')))
    assert.ok(fs.existsSync(path.join(dir, 'plugins', 'rcpt_to.host_list_base.js')))
    assert.equal(fs.realpathSync(path.join(dir, 'node_modules')), fs.realpathSync(modules))
    const noop = writeV4Instance(
      instances.find((i) => i.name === 'noop50') as (typeof instances)[number],
      root,
      modules,
    )
    assert.equal(fs.readdirSync(path.join(noop, 'plugins')).filter((f) => f.startsWith('noop_')).length, 50)
    const target = v4Target(root, '/x/cli.ts')
    assert.deepEqual(target.prepare('nope', '/s'), { unavailable: 'no v4 instance for plugin set "nope"' })
    assert.match(
      String((v4Target(path.join(root, 'missing')).prepare('tls', '/s') as { unavailable: string }).unavailable),
      /not set up/,
    )
    const ok = target.prepare('tls', '/stats') as {
      port: number
      command: { args: string[]; env: Record<string, string> }
    }
    assert.equal(ok.port, v4Port(tls))
    assert.deepEqual(ok.command.args, ['/x/cli.ts', '-c', dir])
    assert.equal(ok.command.env.PERFSTATS_DIR, '/stats')
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('setup writes every set; the runner takes the v4 target', async () => {
    const root = fs.mkdtempSync(path.join(work, 'bench-v4-'))
    assert.equal(setupV4(root).length, instances.length)
    fs.rmSync(root, { recursive: true, force: true })
    const scenarios = path.join(work, `scenarios-${process.pid}.json`)
    fs.writeFileSync(scenarios, JSON.stringify({ warmup: 0, duration: 0, scenarios: [{ name: 'x', plugins: 'nope' }] }))
    const out = path.join(work, `bench-out-${process.pid}`)
    const code = await run(['--scenarios', scenarios, '--targets', 'v4', '--out', out])
    assert.equal(typeof code, 'number')
    fs.rmSync(scenarios)
    fs.rmSync(out, { recursive: true, force: true })
  })
})
