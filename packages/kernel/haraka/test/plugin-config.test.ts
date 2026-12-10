import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createConfigLoader, schema } from '@haraka/config/schema'
import { createLogger, definePluginFor, type KernelPlugin, type PluginName } from '@haraka/core'
import { tmpDir, writeTree } from '../../../../test/support/tmp.ts'
import { followConfig, pluginConfig } from '../src/plugin-config.ts'

const definePlugin = definePluginFor<Record<never, never>>()
const log = createLogger({ sinks: [] }, { scope: 'boot' })
const binding = {
  plugin: 'p' as PluginName,
  scope: { kind: 'server', name: '*' },
  args: {},
  position: 0,
  legacy: false,
} as const

describe('plugin config', () => {
  it('loads the definition config and the ini [policy] section; follows swaps', async () => {
    const dir = tmpDir('pcfg')
    writeTree(dir, {
      'spf.ini': '[main]\nlevel=3\n[policy]\nmfrom=fail = reject 550 5.7.23\n',
      'j.json': '{"a":2}',
      'n.ini': '[main]\n',
    })
    const loader = createConfigLoader({ kind: 'directory', dir, watch: false }, log, { env: {} })
    const s = schema({ main: { level: 'int=1' } })
    const withIni = definePlugin({ name: 'spf', config: { file: 'spf.ini', schema: s } })
    assert.deepEqual(await pluginConfig(loader)(withIni, binding), {
      config: { main: { level: 3 } },
      // ini sections have a null prototype, so a rule cannot be named after an Object.prototype member
      rules: Object.assign(Object.create(null), { 'mfrom=fail': 'reject 550 5.7.23' }),
    })
    const json = definePlugin({ name: 'j', config: { file: 'j.json', schema: schema({ a: 'int' }) } })
    assert.deepEqual(await pluginConfig(loader)(json, binding), { config: { a: 2 } })
    const noPolicy = definePlugin({ name: 'n', config: { file: 'n.ini', schema: s } })
    assert.deepEqual(await pluginConfig(loader)(noPolicy, binding), { config: { main: { level: 1 } } })
    assert.deepEqual(await pluginConfig(loader)(definePlugin({ name: 'bare' }), binding), { config: {} })

    const kp: KernelPlugin = { binding, definition: withIni, config: null }
    const off = await followConfig(loader, kp)
    assert.deepEqual(kp.config, { main: { level: 3 } })
    writeTree(dir, { 'spf.ini': '[main]\nlevel=4\n' })
    await loader.reload('spf.ini')
    assert.deepEqual(kp.config, { main: { level: 4 } })
    off()
    const none: KernelPlugin = { binding, definition: definePlugin({ name: 'x' }), config: 1 }
    ;(await followConfig(loader, none))()
    assert.equal(none.config, 1)
  })
})
