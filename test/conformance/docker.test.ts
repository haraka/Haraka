import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { containerName, reapOrphans, runDetached } from '../../conformance/lib/docker.ts'
import { tmpDir } from '../support/tmp.ts'

const dir = tmpDir('docker')
const log = path.join(dir, 'docker.log')
/** stands in for the docker CLI: logs its arguments, prints $FAKE_STDOUT, exits with $FAKE_EXIT */
const fakeDocker = path.join(dir, 'docker')
fs.writeFileSync(
  fakeDocker,
  `#!${process.execPath}
const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')
if (process.argv[2] === 'ps' && process.env.FAKE_PS) process.stdout.write(process.env.FAKE_PS)
if (process.argv[2] === 'run') process.exit(Number(process.env.FAKE_RUN_EXIT ?? 0))`,
)
fs.chmodSync(fakeDocker, 0o755)
const calls = (): string[][] => {
  const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim() : ''
  fs.rmSync(log, { force: true })
  return text ? text.split('\n').map((l) => JSON.parse(l) as string[]) : []
}

const deadPid = async (): Promise<number> => {
  const child = spawn(process.execPath, ['-e', ''])
  await new Promise((r) => child.once('exit', r))
  return child.pid as number
}

/** runs runDetached in a child process; `then` is what the child does after the container starts */
const inChild = (then: string) => {
  const module = JSON.stringify(path.join(import.meta.dirname, '..', '..', 'conformance', 'lib', 'docker.ts'))
  const script = `const { runDetached } = await import(${module})
const c = await runDetached('haraka-v4-child', ['img'], ${JSON.stringify(fakeDocker)})
process.send?.(c.name, () => { ${then} })`
  return spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
}

describe('docker containers', () => {
  it('names are unique per worktree, process and call', () => {
    const a = containerName('haraka-v4-x', '/Users/m/Dev/haraka-v4-fix wire', 42)
    assert.match(a, /^haraka-v4-x-haraka-v4-fix_wire-42-[0-9a-f]{6}$/)
    assert.notEqual(a, containerName('haraka-v4-x', '/Users/m/Dev/haraka-v4-fix wire', 42))
  })

  it('run labels the container with its owner and stop removes it', async () => {
    calls()
    const c = await runDetached('haraka-v4-t', ['img'], fakeDocker)
    await c.stop()
    const run = calls().find((x) => x[0] === 'run') ?? []
    assert.deepEqual(run.slice(0, 6), [
      'run',
      '-d',
      '--name',
      c.name,
      '--label',
      `haraka-v4.test-owner=${os.hostname()}/${process.pid}`,
    ])
    assert.equal(run.at(-1), 'img')
  })

  it('a failed run removes the half-made container and rethrows', async () => {
    calls()
    process.env.FAKE_RUN_EXIT = '1'
    try {
      await assert.rejects(runDetached('haraka-v4-t', ['img'], fakeDocker))
    } finally {
      delete process.env.FAKE_RUN_EXIT
    }
    const last = calls().at(-1) ?? []
    assert.deepEqual(last.slice(0, 2), ['rm', '-f'])
    assert.match(last[2] ?? '', /^haraka-v4-t-/)
  })

  it('reaps containers whose owner is gone and keeps live ones', async () => {
    calls()
    const host = os.hostname()
    const dead = await deadPid()
    process.env.FAKE_PS = `gone ${host}/${dead}\nmine ${host}/${process.pid}\nelsewhere other-${host}/${dead}\n\n`
    try {
      assert.deepEqual(await reapOrphans(fakeDocker), ['gone'])
    } finally {
      delete process.env.FAKE_PS
    }
    assert.deepEqual(calls().at(-1), ['rm', '-f', 'gone'])
  })

  for (const [how, then, signal] of [
    ['at exit without stop()', 'process.exit(0)', null],
    ['on SIGTERM', 'setInterval(() => {}, 1000)', 'SIGTERM'],
  ] as const) {
    it(`removes a running container ${how}`, async () => {
      calls()
      const child = inChild(then)
      const name = await new Promise<string>((r) => child.once('message', (m) => r(String(m))))
      if (signal) child.kill(signal)
      const [, sig] = await new Promise<[number | null, string | null]>((r) => child.once('exit', (c, s) => r([c, s])))
      assert.equal(sig, signal)
      assert.deepEqual(calls().at(-1), ['rm', '-f', name])
    })
  }
})
