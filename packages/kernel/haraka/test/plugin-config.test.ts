import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createConfigLoader, schema } from '@haraka/config/schema'
import { createServer, definePlugin as defineHarakaPlugin, reject } from 'haraka'
import { recordSink } from './support.ts'
import { createLogger, definePluginFor, type KernelPlugin, type PluginName } from '#core'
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

describe('native plugin config through the server', () => {
  it('a reload swaps the snapshot the hooks read and runs the onReload steps', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-plugin-reload-'))
    const cfg = path.join(root, 'config')
    fs.mkdirSync(cfg)
    const files: Record<string, string> = {
      me: 'mx.test\n',
      services: 'smtp\n',
      plugins: 'greeting\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini': '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'greeting.ini': '[main]\nword=first\n',
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), text)
    const reloaded: unknown[] = []
    const greeting = defineHarakaPlugin({
      name: 'greeting',
      config: { file: 'greeting.ini', schema: { main: { word: 'string=' } } },
      setup(env) {
        env.onReload(() => {
          throw new Error('step failed')
        })
        env.onReload((config) => void reloaded.push(config.main.word))
      },
      hooks: {
        connect: (ctx) => reject(554, '5.7.1', `word ${ctx.config.main.word}`),
      },
    })
    const log = recordSink()
    const server = await createServer({
      config: { dir: cfg, watch: false },
      plugins: [greeting],
      log: { sinks: [log] },
    })
    const banner = async () => {
      const c = server.inject('mx', { ip: '192.0.2.10', port: 1 })
      const text = Buffer.from(await c.read()).toString()
      await c.end()
      return text
    }
    try {
      assert.match(await banner(), /word first/)
      fs.writeFileSync(path.join(cfg, 'greeting.ini'), '[main]\nword=second\n')
      await server.reload()
      assert.match(await banner(), /word second/)
      assert.deepEqual(reloaded, ['second'])
      assert.ok(log.records.some((r) => r.msg === 'reload of greeting.ini failed: step failed'))
    } finally {
      await server.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('native plugin setup order', () => {
  it('runs a module before every plugin it extends, however many those extend; the rest in config order', async () => {
    const order: string[] = []
    const plugin = (name: string, extended: string[] = []) =>
      defineHarakaPlugin({
        name,
        ...(extended.length > 0 && { extends: extended }),
        setup: () => void order.push(name),
      })
    const plugins = [plugin('x'), plugin('y'), plugin('p', ['x', 'y']), plugin('m', ['p'])]
    const server = await createServer({
      config: {
        smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
        http: { main: { enabled: false } },
        log: { main: { level: 'emerg' } },
        plugins: ['x', 'y', 'p', 'm'],
      },
      plugins,
    })
    await server.close()
    const at = (name: string) => order.indexOf(name)
    assert.equal(order.length, 4)
    assert.ok(at('m') < at('p'), order.join(' '))
    assert.ok(at('p') < at('x') && at('p') < at('y'), order.join(' '))
    assert.ok(at('x') < at('y'), order.join(' '))
  })
})
