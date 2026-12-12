import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

import { definePluginFor, loadPlugins, parsePluginsFile, resolvePlugin } from '#core'
import { tmpDir, writeTree } from '../../../../../test/support/tmp.ts'

const definePlugin = definePluginFor<Record<never, never>>()

describe('config/plugins', () => {
  it('parses v3 lines, scope sections, inline args, on_error and timeout_ms', () => {
    const file = parsePluginsFile(
      [
        '# comment',
        'spf',
        'dnsbl zones=a,b ; trailing',
        '[listener:submission]',
        'auth on_error=continue',
        '[sender:Example.ORG]',
        'dkim_sign selector=ex timeout_ms=500',
        '[domain:example.net]',
        'spamassassin reject_threshold=8',
        '[tenant:t1]',
        'quota',
        '[account:u1]',
        'sieve',
        '[server]',
        'queue/smtp_forward',
      ].join('\n'),
    )
    assert.deepEqual(
      file.bindings.map((b) => [
        b.plugin,
        `${b.scope.kind}:${b.scope.name}`,
        b.position,
        b.args,
        b.on_error,
        b.timeout_ms,
      ]),
      [
        ['spf', 'server:*', 0, {}, undefined, undefined],
        ['dnsbl', 'server:*', 1, { zones: 'a,b' }, undefined, undefined],
        ['auth', 'listener:submission', 2, {}, 'continue', undefined],
        ['dkim_sign', 'sender:example.org', 3, { selector: 'ex' }, undefined, 500],
        ['spamassassin', 'domain:example.net', 4, { reject_threshold: '8' }, undefined, undefined],
        ['quota', 'tenant:t1', 5, {}, undefined, undefined],
        ['sieve', 'account:u1', 6, {}, undefined, undefined],
        ['queue/smtp_forward', 'server:*', 7, {}, undefined, undefined],
      ],
    )
  })

  it('refuses malformed lines with the line number', () => {
    for (const [text, msg] of [
      ['[bogus:x]', /line 1: unknown section/],
      ['[listener]', /needs a name/],
      ['[listener:a b]', /bad section/],
      ['p novalue', /expected key=value/],
      ['p on_error=maybe', /on_error must be/],
      ['p timeout_ms=fast', /timeout_ms must be/],
    ] as const) {
      assert.throws(() => parsePluginsFile(text), msg)
    }
  })
})

describe('plugin resolution', () => {
  const root = tmpDir('plugins')
  writeTree(root, {
    'package.json': '{"name":"site","private":true}',
    'plugins/native-ts.ts': "export default { kind: 'plugin', name: 'native-ts', hooks: {} }\n",
    'plugins/native-js.mjs':
      "export default { kind: 'check', name: 'native-js', phase: 'mail', needs: [], run: () => ({}) }\n",
    'plugins/esm.js': "export default { kind: 'policy', name: 'esm', phases: [], decide() {} }\n",
    'plugins/plain.js': "exports.register = function () { this.register_hook('mail', 'hook_mail') }\n",
    'plugins/broken.ts': 'export default 42\n',
    'node_modules/haraka-plugin-v3pkg/package.json': '{"name":"haraka-plugin-v3pkg","main":"index.js"}',
    'node_modules/haraka-plugin-v3pkg/index.js': 'exports.register = function () {}\n',
    'node_modules/haraka-plugin-v4pkg/package.json': '{"name":"haraka-plugin-v4pkg","type":"module","main":"index.js"}',
    'node_modules/haraka-plugin-v4pkg/index.js': "export default { kind: 'plugin', name: 'v4pkg' }\n",
    'node_modules/bare/package.json': '{"name":"bare","main":"index.js"}',
    'node_modules/bare/index.js': 'module.exports = {}\n',
    // v3's package directory in plugins/, its main in dist/ (a TypeScript plugin's build)
    'plugins/dirpkg/package.json': '{"name":"dirpkg","main":"dist/index.js"}',
    'plugins/dirpkg/dist/index.js': 'exports.register = function () {}\n',
  })
  const bind = (text: string) => parsePluginsFile(text).bindings

  it('tells native from v3 plugins by file and package', async () => {
    const byValue = [definePlugin({ name: 'given' })]
    const kinds = []
    for (const b of bind('given\nnative-ts\nnative-js\nesm\nplain\nv3pkg\nv4pkg\nbare')) {
      const s = await resolvePlugin(b, { root, byValue })
      kinds.push(s.kind === 'native' ? `native:${s.definition.name}` : `legacy:${s.form}`)
    }
    assert.deepEqual(kinds, [
      'native:given',
      'native:native-ts',
      'native:native-js',
      'native:esm',
      'legacy:plain',
      'legacy:package',
      'native:v4pkg',
      'legacy:package',
    ])
    await assert.rejects(resolvePlugin(bind('broken')[0] as never, { root }), { code: 'PLUGIN_INVALID' })
    await assert.rejects(resolvePlugin(bind('nowhere')[0] as never, { root }), { code: 'PLUGIN_NOT_FOUND' })
  })

  it('notFound words the error for a name nothing provides, and never shadows a plugin that exists', async () => {
    const notFound = (name: string) => (name === 'nowhere' || name === 'plain' ? `install ${name}` : undefined)
    const at = (name: string) => resolvePlugin(bind(name)[0] as never, { root, notFound })
    await assert.rejects(at('nowhere'), { code: 'PLUGIN_NOT_FOUND', message: 'install nowhere' })
    await assert.rejects(at('elsewhere'), { code: 'PLUGIN_NOT_FOUND', message: /plugin elsewhere not found/ })
    assert.equal((await at('plain')).kind, 'legacy')
  })

  it('searches the fallback dirs last, as v3 searched its core plugins after the install', async () => {
    const core = tmpDir('core-plugins')
    writeTree(core, { 'plain.js': 'exports.register = function () {}\n', 'queue/fwd.js': '\n' })
    const at = async (name: string) => resolvePlugin(bind(name)[0] as never, { root, fallbackDirs: [core] })
    assert.deepEqual(await at('plain'), { kind: 'legacy', form: 'plain', path: path.join(root, 'plugins', 'plain.js') })
    assert.deepEqual(await at('queue/fwd'), { kind: 'legacy', form: 'plain', path: path.join(core, 'queue', 'fwd.js') })
    await assert.rejects(at('nowhere'), { code: 'PLUGIN_NOT_FOUND' })
    await assert.rejects(at('tls'), { code: 'PLUGIN_NOT_FOUND' })
    assert.deepEqual(await at('dirpkg'), {
      kind: 'legacy',
      form: 'package',
      path: path.join(fs.realpathSync(root), 'plugins', 'dirpkg'),
    })
  })

  it('searches fallbackPackages for haraka-plugin-<name> last: the install and the built-ins win', async () => {
    const own = tmpDir('own-packages')
    const pkg = (name: string) => ({
      [`node_modules/haraka-plugin-${name}/package.json`]: `{"name":"haraka-plugin-${name}","main":"index.js"}`,
      [`node_modules/haraka-plugin-${name}/index.js`]: 'exports.hook_rcpt = (next) => next()\n',
    })
    writeTree(own, { ...pkg('shipped'), ...pkg('v3pkg'), ...pkg('builtin') })
    const builtin = definePlugin({ name: 'builtin' })
    const at = (name: string) =>
      resolvePlugin(bind(name)[0] as never, { root, builtins: [builtin], fallbackPackages: own })
    assert.deepEqual(await at('shipped'), {
      kind: 'legacy',
      form: 'package',
      path: path.join(fs.realpathSync(own), 'node_modules', 'haraka-plugin-shipped'),
    })
    assert.deepEqual(await at('v3pkg'), {
      kind: 'legacy',
      form: 'package',
      path: path.join(fs.realpathSync(root), 'node_modules', 'haraka-plugin-v3pkg'),
    })
    assert.deepEqual(await at('builtin'), { kind: 'native', definition: builtin, from: 'value' })
    await assert.rejects(at('nowhere'), { code: 'PLUGIN_NOT_FOUND' })
    // an install that has haraka as a dependency sees haraka's own plugins hoisted: they are not the install's
    const install = path.join(own, 'install')
    fs.mkdirSync(install)
    assert.deepEqual(
      await resolvePlugin(bind('builtin')[0] as never, { root: install, builtins: [builtin], fallbackPackages: own }),
      { kind: 'native', definition: builtin, from: 'value' },
    )
  })

  it('loadPlugins keeps config/plugins order, wraps v3 plugins when a legacy loader is given', async () => {
    const file = parsePluginsFile('native-ts\nplain\nv4pkg')
    const listed = await loadPlugins({ root, file })
    assert.deepEqual(
      listed.plugins.map((p) => p.definition.name),
      ['native-ts', 'v4pkg'],
    )
    assert.deepEqual(
      listed.unloaded.map((u) => u.binding.plugin),
      ['plain'],
    )
    const wrapped = await loadPlugins({
      root,
      file,
      legacy: async (source, binding) => definePlugin({ name: `${binding.plugin}@${source.form}` }),
      config: async (definition) =>
        definition.name === 'v4pkg' ? { config: { a: 1 }, rules: { 'x=1': 'reject' } } : { config: {} },
    })
    assert.deepEqual(
      wrapped.plugins.map((p) => [p.definition.name, p.binding.legacy, p.binding.position, p.config, p.rules]),
      [
        ['native-ts', false, 0, {}, undefined],
        ['plain@plain', true, 1, {}, undefined],
        ['v4pkg', false, 2, { a: 1 }, { 'x=1': 'reject' }],
      ],
    )
  })
})
