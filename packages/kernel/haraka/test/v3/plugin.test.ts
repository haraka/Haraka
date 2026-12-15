import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'

import config from '@haraka/config'
import * as constants from '@haraka/constants'

import { projectConfig } from '../../src/v3/connection.ts'
import { Plugin, loadAndCompile, newGlobals, registry } from '../../src/v3/plugin.ts'
import { logger } from '../../src/v3/logger.ts'
import outbound, { queued } from '../../src/v3/outbound.ts'

const tmp = fs.mkdtempSync(path.join(import.meta.dirname, '.tmp-'))
const write = (rel: string, body: string) => {
  const p = path.join(tmp, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, body)
}
const project = (name: string) => path.join(tmp, name)
let lines: string[] = []
const sink = logger.sink

before(() => {
  write('pkg/package.json', '{"name":"haraka-plugin-pkg","main":"index.js"}')
  write('pkg/config/pkg.ini', 'enabled=true\n')
  write(
    'pkg/index.js',
    `exports.register = function () { this.register_hook('rcpt', 'check', 5); this.cfg = this.config.get('pkg.ini') }
exports.hook_mail = function (next) { next(OK) }
exports.check = function (next, c, params) { next(params[0].address() ? DENY : CONT) }
exports.seen_server = typeof server
leakedGlobal = 1
`,
  )
  write('pkg/node_modules/base/package.json', '{"name":"base"}')
  write(
    'pkg/node_modules/base/index.js',
    `exports.register = function () { this.base_registered = true }\nexports.shared = function () { return 'base' }\nexports.hook_mail = function () { return 'base mail' }`,
  )
  write('core/package.json', '{"name":"core-like"}')
  write('core/helper.js', 'module.exports = "root helper"')
  write('core/config/plain.ini', 'x=1\n')
  write(
    'core/plugins/plain.js',
    `const helper = require('./helper')
const local = require('./local_dep')
const cfg = require('./config')
const outbound = require('../outbound')
const util = require('node:util')
exports.hook_connect = function (next) { next(DENYSOFT, helper + ' ' + local) }
exports.info = { helper, local, stats: outbound.get_stats(), cfgType: typeof cfg.get, util: typeof util.format, hasURL: typeof URL, isArray: [] instanceof Array, server: typeof server, ok: OK }
exports.self = this
console.log('plain says hi')
`,
  )
  write(
    'core/plugins/esm.js',
    `import util from 'node:util'
import helper from '../helper.js'
export function register() { this.register_hook('rcpt', 'check') }
export function check(next) { next(DENY, \`esm \${typeof util.format} \${helper}\`) }
export const seen = { ok: OK, server: typeof server }
`,
  )
  write('core/plugins/local_dep.js', 'module.exports = "plugin-dir dep"')
  write('core/plugins/sloppy.js', 'undeclared = 1')
  write('core/plugins/child.js', `exports.register = function () { this.inherits('plain') }`)
  write('core/plugins/package_dir/package.json', '{"name":"package_dir","main":"main.js"}')
  write('core/plugins/package_dir/main.js', 'exports.from_dir = true')
})

after(() => fs.rmSync(tmp, { recursive: true, force: true }))

afterEach(() => {
  delete process.env.HARAKA_TEST_ROOT
  delete process.env.HARAKA
  delete process.env.HARAKA_TEST_DIR
  logger.sink = sink
  logger.set_loglevel('WARN')
})

const at = (dir: string) => {
  process.env.HARAKA_TEST_ROOT = project(dir)
  lines = []
  logger.sink = (l) => void lines.push(l)
}

describe('package plugins', () => {
  it('load with real require, constants and server global, exports copied onto the instance', () => {
    at('pkg')
    const plugin = new Plugin('haraka-plugin-pkg')
    assert.equal(plugin.name, 'pkg')
    assert.ok(plugin.hasPackageJson)
    // v3 #3730: before the package loads
    assert.equal(plugin.seen_server, 'object')
    assert.equal((globalThis as Record<string, unknown>).server, registry.server)
    assert.equal(plugin.address_shape, 'rfc2821')
    assert.deepEqual(newGlobals.get('pkg'), ['leakedGlobal'])
    assert.ok(lines.some((l) => l.includes('plugin created globals while loading: leakedGlobal')))
    delete (globalThis as Record<string, unknown>).leakedGlobal
    plugin.register()
    assert.equal(plugin.cfg.main.enabled, 'true')
  })

  it('register_hook feeds the LegacyHookRunner, which runs the plugin', () => {
    at('pkg')
    const plugin = loadAndCompile('pkg')
    plugin.register_hook('mail', 'hook_mail', 'bogus')
    plugin.register_hook('mail', 'hook_mail', 999)
    plugin.register_hook('mail', 'hook_mail', -999)
    plugin.register()
    assert.deepEqual(plugin.hooks.rcpt, ['check'])
    assert.deepEqual(
      (registry.registered_hooks.mail ?? []).slice(-3).map((h) => h.priority),
      [0, 100, -100],
    )
    const target = { logdebug() {}, loginfo() {}, logerror() {}, logcrit() {} }
    assert.equal((registry.runner.run('mail', target) as { retval: number }).retval, constants.ok)
  })

  it('inherits copies missing methods, calls the base register, finds v3 bases in the bundled dir, skips an unresolvable base', () => {
    at('pkg')
    const plugin = new Plugin('pkg')
    plugin.inherits('base')
    assert.equal(plugin.shared(), 'base')
    assert.notEqual(plugin.hook_mail, plugin.base.base?.hook_mail)
    assert.ok(plugin.base_registered)
    lines = []
    logger.set_loglevel('DEBUG')
    plugin.inherits('nope/base')
    assert.ok(lines.some((l) => l.includes("inherits('nope/base') not resolvable")))
    plugin.inherits('auth/auth_base')
    assert.equal(typeof plugin.check_plain_passwd, 'function')
  })

  it('haraka_require serves the outbound shim and resolves the rest from the project', () => {
    at('core')
    const plugin = new Plugin('plain')
    assert.equal(plugin.haraka_require('outbound'), outbound)
    assert.equal(plugin.core_require('helper'), 'root helper')
  })

  it('resolve npm plugins and inherits() bases as Node does: a node_modules above the install root', () => {
    write('hoist/app/plugins/.keep', '')
    write(
      'hoist/node_modules/haraka-plugin-hoisted/package.json',
      '{"name":"haraka-plugin-hoisted","main":"lib/main.js"}',
    )
    write(
      'hoist/node_modules/haraka-plugin-hoisted/lib/main.js',
      `exports.register = function () { this.inherits('haraka-plugin-hoisted-base') }`,
    )
    write('hoist/node_modules/haraka-plugin-hoisted-base/package.json', '{"name":"haraka-plugin-hoisted-base"}')
    write('hoist/node_modules/haraka-plugin-hoisted-base/index.js', `exports.shared = function () { return 'base' }`)
    at('hoist/app')
    const plugin = new Plugin('hoisted')
    plugin.register()
    assert.equal(plugin.plugin_path, path.join(tmp, 'hoist/node_modules/haraka-plugin-hoisted/package.json'))
    assert.equal(plugin.shared(), 'base')
  })

  it('honours HARAKA, HARAKA_TEST_DIR and the missing-plugin error', () => {
    at('core')
    process.env.HARAKA = project('core')
    assert.equal(new Plugin('plain').config.root_path, path.join(project('core'), 'config'))
    delete process.env.HARAKA
    process.env.HARAKA_TEST_DIR = project('core')
    assert.equal(new Plugin('plain').config.root_path, path.join(project('core'), 'config'))
    at('pkg')
    process.env.HARAKA_TEST_ROOT = path.join(tmp, 'nowhere')
    assert.throws(() => new Plugin('ghost'), /could not find path to plugin ghost/)
    const p = Object.create(Plugin.prototype)
    assert.equal(p._get_plugin_path.call(Object.assign(p, { name: 'ghost' })), undefined)
  })
})

describe("an install's own haraka-config 1.x", () => {
  it('is not used: v3 plugins read through @haraka/config', () => {
    write('own1x/config/own.ini', '[main]\nfrom=file\n')
    write(
      'own1x/plugins/own.js',
      `exports.register = function () { this.cfg = this.config.get('own.ini') }
exports.required = require('haraka-config')`,
    )
    write('own1x/node_modules/haraka-config/package.json', '{"name":"haraka-config","version":"1.8.0"}')
    write(
      'own1x/node_modules/haraka-config/index.js',
      `class Config {
  arrange_args([name, ...rest]) { return [name, 'value', undefined, undefined] }
  get() { return 'from haraka-config 1.x' }
  module_config() { return new Config() }
}
module.exports = new Config()`,
    )
    at('own1x')
    assert.equal(projectConfig(), config)
    const plugin = new Plugin('own')
    plugin.register()
    assert.equal(plugin.cfg.main.from, 'file')
    assert.equal(plugin.required, config)
  })
})

describe('plain-file plugins (same-realm function wrapper)', () => {
  it('get the v3 sandbox names, host-realm globals, and a console routed to the logger', () => {
    at('core')
    logger.set_loglevel('INFO')
    const plugin = new Plugin('plain')
    assert.ok(!plugin.hasPackageJson)
    assert.deepEqual(plugin.info, {
      helper: 'root helper',
      local: 'plugin-dir dep',
      stats: `${queued.length}/0/0`,
      cfgType: 'function',
      util: 'function',
      hasURL: 'function',
      isArray: true,
      server: 'object',
      ok: constants.ok,
    })
    assert.equal(plugin.self.exports, plugin, 'top-level this is the per-plugin scope, as the vm context global was')
    assert.ok(lines.includes('[INFO] [boot] [plain] plain says hi'))
    assert.equal(plugin.address_shape, 'modern')
  })

  // v3 #3730: a plugin file with import or export is an ES module
  it('an ES module file loads with require(esm), its exports on the instance, the constants and server global', () => {
    at('core')
    const plugin = new Plugin('esm')
    plugin.register()
    assert.deepEqual(plugin.hooks.rcpt, ['check'])
    assert.deepEqual(plugin.seen, { ok: constants.ok, server: 'object' })
    let answer: unknown[] = []
    plugin.check((...args: unknown[]) => {
      answer = args
    })
    assert.deepEqual(answer, [constants.deny, 'esm function root helper'])
    assert.equal(plugin.address_shape, 'modern')
  })

  it('compile in strict mode, so an implicit global throws as it did under v3', () => {
    at('core')
    assert.throws(() => new Plugin('sloppy'), /undeclared is not defined/)
    assert.equal((globalThis as Record<string, unknown>).undeclared, undefined)
  })

  it('loadAndCompile runs a plain plugin once, and an error names its own line', () => {
    at('core')
    write(
      'core/plugins/counted.js',
      'process.env.V3_PLUGIN_RUNS = String(Number(process.env.V3_PLUGIN_RUNS ?? 0) + 1)\n',
    )
    loadAndCompile('counted')
    assert.equal(process.env.V3_PLUGIN_RUNS, '1')
    delete process.env.V3_PLUGIN_RUNS
    write('core/plugins/crash.js', '// one\n// two\nthrow new Error("boom")\n')
    assert.throws(
      () => new Plugin('crash'),
      (err: Error) => /crash\.js:3:/.test(err.stack ?? ''),
    )
  })

  it('inherit another plain plugin', () => {
    at('core')
    const child = new Plugin('child')
    child.register()
    assert.equal(typeof child.hook_connect, 'function')
    assert.ok(child.base.plain)
  })

  it('a folder under plugins/ is a package plugin', () => {
    at('core')
    const p = new Plugin('package_dir')
    assert.ok(p.hasPackageJson)
    assert.equal(p.from_dir, true)
  })

  it('an unreadable plugin file fails with the v3 message', () => {
    at('core')
    const p = Object.create(Plugin.prototype)
    assert.throws(
      () => p._load_plain.call(Object.assign(p, { name: 'gone' }), path.join(tmp, 'core/plugins/gone.js')),
      /Loading plugin gone failed/,
    )
  })
})

describe('globals report', () => {
  it('appends one JSON line per process when HARAKA_LEGACY_GLOBALS_REPORT is set', async () => {
    const out = path.join(tmp, 'globals.jsonl')
    const script = `process.env.HARAKA_TEST_ROOT = ${JSON.stringify(project('pkg'))}
const { Plugin } = await import(${JSON.stringify(new URL('../../src/v3/plugin.ts', import.meta.url).href)})
new Plugin('pkg')
globalThis.atRuntime = 1`
    const { execFileSync } = createRequire(import.meta.url)('node:child_process')
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HARAKA_LEGACY_GLOBALS_REPORT: out },
    })
    const row = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.deepEqual(row.rows[0], { plugin: 'pkg', at: 'load', keys: ['leakedGlobal'] })
    assert.deepEqual(
      row.rows[1].keys.filter((k: string) => k !== 'leakedGlobal'),
      ['atRuntime'],
    )
  })
})
