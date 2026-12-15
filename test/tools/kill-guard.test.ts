import assert from 'node:assert/strict'
import { execFile, execFileSync, fork, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { inheritsCoverage, installKillGuard } from '../../tools/coverage/kill-guard.ts'
import { withKillGuard } from '../../tools/coverage/run.ts'
import { withoutCoverage } from '../../conformance/lib/spawn.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kill-guard-'))
const report = path.join(dir, 'report')
const SLEEP = ['-e', 'setTimeout(() => {}, 10000)']
const sleeper = path.join(dir, 'sleep.cjs')
fs.writeFileSync(sleeper, 'setTimeout(() => {}, 10000)\n')
const exited = (c: { once(e: 'exit', f: () => void): unknown }) => new Promise<void>((r) => c.once('exit', () => r()))
const withCov = { ...process.env, NODE_V8_COVERAGE: path.join(dir, 'cov') }
const noCov = { ...process.env, NODE_V8_COVERAGE: '' }

after(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('withoutCoverage', () => {
  it('keeps a child from writing coverage even though Node propagates NODE_V8_COVERAGE', async () => {
    const out = fs.mkdtempSync(path.join(dir, 'cov-'))
    const saved = process.env.NODE_V8_COVERAGE
    process.env.NODE_V8_COVERAGE = out
    try {
      const { NODE_V8_COVERAGE: _, ...deleted } = process.env
      await exited(spawn(process.execPath, ['-e', ''], { env: deleted }))
      assert.equal(fs.readdirSync(out).length, 1, 'deleting the variable does not stop Node propagating it')
      fs.rmSync(out, { recursive: true, force: true })
      fs.mkdirSync(out)
      await exited(spawn(process.execPath, ['-e', ''], { env: withoutCoverage(process.env) }))
      assert.equal(fs.readdirSync(out).length, 0)
    } finally {
      if (saved === undefined) delete process.env.NODE_V8_COVERAGE
      else process.env.NODE_V8_COVERAGE = saved
    }
  })
})

describe('kill guard', () => {
  let outer = ''
  before(() => {
    outer = installKillGuard(report)
    assert.equal(installKillGuard(report), report)
  })
  after(() => {
    installKillGuard(outer)
  })
  const read = () => (fs.existsSync(report) ? fs.readFileSync(report, 'utf8') : '')

  it('records a SIGKILL of a live child that inherited NODE_V8_COVERAGE, by kill() and by process.kill()', async () => {
    const a = spawn(process.execPath, SLEEP, { env: withCov })
    a.kill('SIGKILL')
    await exited(a)
    assert.match(
      read(),
      /SIGKILL to spawn\(.*\) pid \d+, spawned\n[\s\S]*kill-guard\.test\.ts[\s\S]*which inherited NODE_V8_COVERAGE/,
    )
    const b = fork(sleeper, [], { env: withCov })
    process.kill(b.pid as number, 9)
    await exited(b)
    assert.match(read(), /fork\(.*sleep\.cjs\)/)
    const c = spawn(process.execPath, SLEEP, { env: withCov, detached: true })
    process.kill(-(c.pid as number), 'SIGKILL')
    await exited(c)
    assert.match(read(), /the process group of spawn/)
  })

  it('ignores children without coverage, other signals, and children already gone', async () => {
    fs.rmSync(report, { force: true })
    const a = spawn(process.execPath, SLEEP, { env: noCov })
    a.kill('SIGKILL')
    const b = spawn(process.execPath, SLEEP, { env: withCov })
    b.kill('SIGTERM')
    const c = execFile(process.execPath, ['-e', ''], { env: withCov })
    await Promise.all([exited(a), exited(b), exited(c)])
    c.kill('SIGKILL')
    process.kill(process.pid, 0)
    assert.equal(read(), '')
    assert.equal(inheritsCoverage({ NODE_V8_COVERAGE: '' }), false)
    assert.equal(inheritsCoverage({ NODE_V8_COVERAGE: 'x' }), true)
    const saved = process.env.NODE_V8_COVERAGE
    process.env.NODE_V8_COVERAGE = 'parent'
    // Node copies the parent's value into an env without the key
    assert.equal(inheritsCoverage({}), true)
    assert.equal(inheritsCoverage(undefined), true)
    delete process.env.NODE_V8_COVERAGE
    assert.equal(inheritsCoverage({}), false)
    if (saved !== undefined) process.env.NODE_V8_COVERAGE = saved
  })

  it('keeps util.promisify(execFile) resolving { stdout, stderr }, with the child, and rejecting with them', async () => {
    const { promisify } = await import('node:util')
    const cp = await import('node:child_process')
    const run = promisify(cp.execFile)
    const p = run(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err")'])
    assert.ok((p as unknown as { child: unknown }).child)
    assert.deepEqual(await p, { stdout: 'out', stderr: 'err' })
    await assert.rejects(
      run(process.execPath, ['-e', 'process.stdout.write("x"); process.exit(2)']),
      (e: Error & { stdout?: string; code?: number }) => e.stdout === 'x' && e.code === 2,
    )
    assert.equal((await promisify(cp.exec)('echo hi')).stdout, 'hi\n')
  })

  it('withKillGuard sets NODE_OPTIONS and the report path for the run, then restores them', async () => {
    const saved = process.env.NODE_OPTIONS
    process.env.NODE_OPTIONS = '--no-warnings'
    const seen = await withKillGuard('/tmp/r', async () => [process.env.NODE_OPTIONS, process.env.HARAKA_KILL_GUARD])
    assert.match(seen[0] as string, /^--no-warnings --import=".*\/kill-guard\.ts"$/)
    assert.equal(seen[1], '/tmp/r')
    assert.equal(process.env.NODE_OPTIONS, '--no-warnings')
    delete process.env.NODE_OPTIONS
    const loaded = await withKillGuard('/tmp/r', async () =>
      execFileSync(process.execPath, ['-p', "Boolean(globalThis[Symbol.for('haraka.killGuard')]?.installed)"], {
        encoding: 'utf8',
      }),
    )
    assert.equal(loaded.trim(), 'true')
    assert.equal(process.env.NODE_OPTIONS, undefined)
    if (saved !== undefined) process.env.NODE_OPTIONS = saved
  })
})
