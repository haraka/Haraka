import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createLogger, HarakaError, PluginError } from '#core'
import { tmpDir, writeTree } from '../../../../test/support/tmp.ts'
import { bootFailure, checkConfig, runDaemon } from '../src/cli.ts'
import { createServer } from '../src/create-server.ts'

const log = createLogger({ sinks: [] }, { scope: 'boot' })
const PROBLEM = 'smtp.ini: expected a duration such as 30s, 5m or 250ms'

// @haraka/config/schema owns ConfigError and imports nothing from core; boot and `config check` must still see a HarakaError
const configError = (err: unknown) =>
  err instanceof HarakaError &&
  err.name === 'ConfigError' &&
  err.code === 'CONFIG_INVALID' &&
  err.temporary === false &&
  err.message === PROBLEM &&
  (err as HarakaError & { issues: readonly { path: readonly string[] }[] }).issues[0]?.path.join('.') ===
    'main.drain_timeout'

describe('a config error', () => {
  const dir = tmpDir('config-error')
  writeTree(dir, { 'smtp.ini': '[main]\ndrain_timeout=soon\n' })

  it('fails boot with its code, message and issues', async () => {
    await assert.rejects(runDaemon(dir, log, import.meta.filename), configError)
    await assert.rejects(createServer({ config: { dir, watch: false } }), configError)
  })

  it('is named by config check, with its file once', async () => {
    assert.deepEqual(
      (await checkConfig(dir)).problems.filter((p) => p.includes('smtp.ini')),
      [PROBLEM],
    )
    const other = tmpDir('config-error-files')
    writeTree(other, { 'smtp.ini': '[main]\nlisten=/run/haraka.sock\n', 'connection.ini': '[max]\nrcpts=-1\n' })
    assert.deepEqual(
      (await checkConfig(other)).problems
        .filter((p) => /smtp\.ini|connection\.ini/.test(p))
        .map((p) => p.split(':')[0]),
      ['connection.ini line 2', 'smtp.ini [main] listen'],
    )
  })

  it('stops the CLI with its message alone; any other error with its stack', () => {
    assert.equal(bootFailure(new HarakaError('CONFIG_INVALID', PROBLEM)), `[boot] ${PROBLEM}\n`)
    const scoped = 'config/plugins [domain:example.test] headers: [domain:] sections do not apply to v3 plugins yet'
    assert.equal(bootFailure(new HarakaError('PLUGINS_FILE_INVALID', scoped)), `[boot] ${scoped}\n`)
    const bug = new TypeError('x is undefined')
    assert.equal(bootFailure(bug), `[boot] ${bug.stack}\n`)
    // a plugin crash at boot: the message, then the stack of the bug it wraps
    const crash = new PluginError('broken', 'init_master', 'throw', bug)
    assert.equal(bootFailure(crash), `[boot] ${crash.message}\n${bug.stack}\n`)
  })
})

describe("v3's smtp.ini [main] user and group", () => {
  const refusal = (keys: string) =>
    `smtp.ini line 2: [main] ${keys}: v4 does not drop privileges; remove ${keys.includes(',') ? 'them' : 'it'} and run Haraka as that user (systemd User=, AmbientCapabilities=CAP_NET_BIND_SERVICE)`

  for (const [ini, keys] of [
    ['[main]\nuser=smtp\ngroup=smtp\n', 'user, group'],
    ['[main]\ngroup=\n', 'group'],
  ] as const) {
    it(`${keys}: refuse the start and are an error in config check`, async () => {
      const dir = tmpDir('config-v3-user')
      writeTree(dir, { 'smtp.ini': ini })
      const refused = (err: unknown) =>
        err instanceof HarakaError && err.code === 'CONFIG_INVALID' && err.message === refusal(keys)
      await assert.rejects(runDaemon(dir, log, import.meta.filename), refused)
      await assert.rejects(createServer({ config: { dir, watch: false } }), refused)
      const { problems, notes } = await checkConfig(dir)
      assert.deepEqual(
        problems.filter((p) => /user|group/.test(p)),
        [refusal(keys)],
      )
      assert.deepEqual(
        notes.filter((n) => /user|group/.test(n)),
        [],
      )
    })
  }
})
