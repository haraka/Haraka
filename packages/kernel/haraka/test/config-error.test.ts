import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createLogger, HarakaError } from '#core'
import { tmpDir, writeTree } from '../../../../test/support/tmp.ts'
import { checkConfig, runDaemon } from '../src/cli.ts'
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

  it('is named by config check', async () => {
    assert.ok((await checkConfig(dir)).problems.includes(`smtp.ini: ${PROBLEM}`))
  })
})

describe("v3's smtp.ini [main] user and group", () => {
  const refusal = (keys: string) =>
    `smtp.ini [main] ${keys}: v4 does not drop privileges; remove ${keys.includes(',') ? 'them' : 'it'} and run Haraka as that user (systemd User=, AmbientCapabilities=CAP_NET_BIND_SERVICE)`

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
        [`smtp.ini: ${refusal(keys)}`],
      )
      assert.deepEqual(
        notes.filter((n) => /user|group/.test(n)),
        [],
      )
    })
  }
})
