import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createLogger, HarakaError } from '@haraka/core'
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
