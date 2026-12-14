import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { SMOKE_PORTS, smokeRunArgs, smokeSummary } from '../../../../../conformance/admin/docker/smoke.ts'
import { tmpDir } from '../../../../../test/support/tmp.ts'

test('docker smoke runner: hardened run arguments and the summary', () => {
  const args = smokeRunArgs('haraka:4', 'vol')
  for (const flag of ['--read-only', '--cap-drop', 'no-new-privileges:true']) assert.ok(args.includes(flag), flag)
  assert.equal(args.at(-1), 'haraka:4')
  assert.equal(args.filter((a) => a.startsWith('127.0.0.1::')).length, SMOKE_PORTS.length)
  for (const port of [25, 587, 443]) assert.ok(args.includes(`127.0.0.1::${port}`), `publishes ${port}`)
  assert.equal(args.filter((a) => a.startsWith('HARAKA_ADMIN_PASSWORD')).length, 0)
  assert.equal(
    smokeSummary([
      { step: 'a', ok: true, detail: '' },
      { step: 'b', ok: false, detail: 'why' },
    ]),
    'ok   a\nFAIL b: why',
  )
})

const entrypoint = path.join(import.meta.dirname, '..', '..', 'docker', 'entrypoint.sh')

test('entrypoint: the admin password goes to a 0600 file, never to a command line', async () => {
  const dir = tmpDir('entrypoint')
  const log = path.join(dir, 'argv.log')
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  // the image's node: records what it is asked to run
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`, { mode: 0o755 })
  await promisify(execFile)('sh', [entrypoint], {
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HARAKA_DOMAIN: 'example.test',
      HARAKA_HOST: 'mx.example.test',
      HARAKA_ADMIN: 'ops@example.test',
      HARAKA_ADMIN_PASSWORD: 'preset-secret-1',
      HARAKA_PUBLIC_IPS: '192.0.2.1 2001:db8::1',
    },
  })
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n')
  assert.deepEqual(calls, [
    '/app/packages/kernel/suite/dist/bundle/cli.js quickstart example.test --dir /data --password-file /data/admin.password --no-start-hint --host mx.example.test --admin ops@example.test --ip 192.0.2.1 --ip 2001:db8::1',
    '/app/packages/kernel/suite/dist/cli.js -c /data',
  ])
})

test('entrypoint: an empty volume without HARAKA_DOMAIN says how to run quickstart and starts nothing', async () => {
  const dir = tmpDir('entrypoint-empty')
  const log = path.join(dir, 'argv.log')
  fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`, { mode: 0o755 })
  await assert.rejects(
    promisify(execFile)('sh', [entrypoint], { env: { PATH: `${dir}:/usr/bin:/bin` } }),
    (err: { stderr: string }) => /HARAKA_DOMAIN/.test(err.stderr) && /quickstart/.test(err.stderr),
  )
  assert.equal(fs.existsSync(log), false)
})

const dockerfile = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'docker', 'Dockerfile'), 'utf8')

test('Dockerfile: per-platform prebuilds pass the native addon check, a compiled addon fails it', async () => {
  const check = /&& (! find -L node_modules\/ .*)$/m.exec(dockerfile)?.[1]
  assert.ok(check)
  const run = async (addon: string) => {
    const dir = tmpDir('native-addons')
    fs.mkdirSync(path.join(dir, 'node_modules', path.dirname(addon)), { recursive: true })
    fs.writeFileSync(path.join(dir, 'node_modules', addon), '')
    return promisify(execFile)('sh', ['-c', check], { cwd: dir }).then(
      () => true,
      () => false,
    )
  }
  assert.equal(await run('haraka-plugin-syslog/prebuilds/linux-arm64/haraka-plugin-syslog.glibc.node'), true)
  assert.equal(await run('haraka-plugin-syslog/build/Release/syslog.node'), false)
})
