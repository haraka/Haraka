import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { main } from '../src/cli.ts'
import { runPluginCli, scaffoldPlugin, validatePluginName } from '../src/cli-plugin.ts'

const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')

async function runCli(args: string[]): Promise<{ code: unknown; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(args, {
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    fetch: (...a) => fetch(...a),
  })
  return { code, out: out.join(''), err: err.join('') }
}

/**
 * Runs a scaffolded test file as its author would. Without NODE_TEST_CONTEXT, which this runner sets: a child that
 * inherits it reports to the parent and exits 0 even when its tests fail.
 */
function runGeneratedTest(root: string, testFile: string): void {
  const { NODE_V8_COVERAGE: _coverage, NODE_TEST_CONTEXT: _context, ...env } = process.env
  execFileSync(process.execPath, ['--test', testFile], { cwd: root, env, stdio: 'pipe' })
}

describe('haraka -p / --plugin scaffold', () => {
  let root: string

  beforeEach(() => {
    fs.mkdirSync(work, { recursive: true })
    root = fs.mkdtempSync(path.join(work, 'cli-plugin-'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('validates plugin names and rejects traversal, separators and control characters', () => {
    assert.equal(validatePluginName('my_plugin'), null)
    assert.equal(validatePluginName('my-plugin'), null)
    assert.equal(validatePluginName('data.my_check'), null)
    assert.equal(validatePluginName('plugin123'), null)

    assert.match(validatePluginName('') ?? '', /must not be empty/)
    assert.match(validatePluginName('../evil') ?? '', /path separators/)
    assert.match(validatePluginName('foo/bar') ?? '', /path separators/)
    assert.match(validatePluginName('foo\\bar') ?? '', /path separators/)
    assert.match(validatePluginName('a..b') ?? '', /\.\./)
    assert.match(validatePluginName('bad\x00name') ?? '', /control characters/)
    assert.match(validatePluginName('bad\nname') ?? '', /control characters/)
    assert.match(validatePluginName('.hidden') ?? '', /invalid plugin name/)
    assert.match(validatePluginName('trailing.') ?? '', /invalid plugin name/)
    assert.match(validatePluginName('has space') ?? '', /invalid plugin name/)
  })

  it('scaffolds a working v4 native TypeScript plugin, test file and README', async () => {
    const res = await runCli(['-p', 'greeting_guard', '-c', root])
    assert.equal(res.code, 0)
    assert.match(res.out, /Plugin greeting_guard created \(v4 native TS\)/)

    const pluginFile = path.join(root, 'plugins', 'greeting_guard.ts')
    const testFile = path.join(root, 'test', 'greeting_guard.test.ts')
    const docFile = path.join(root, 'docs', 'plugins', 'greeting_guard.md')
    assert.ok(fs.existsSync(pluginFile))
    assert.ok(fs.existsSync(testFile))
    assert.ok(fs.existsSync(docFile))

    const src = fs.readFileSync(pluginFile, 'utf8')
    assert.match(src, /import \{ definePlugin, reject \} from 'haraka'/)
    assert.match(src, /name: 'greeting_guard'/)
    assert.match(src, /file: 'greeting_guard\.ini'/)

    const doc = fs.readFileSync(docFile, 'utf8')
    assert.match(doc, /# greeting_guard/)
    assert.match(doc, /haraka -t greeting_guard/)

    // The generated node:test file runs and passes against the real haraka server
    runGeneratedTest(root, testFile)

    // And haraka -t runs the scaffolded native plugin directly
    const tested = await runCli(['-t', 'greeting_guard', '-c', root])
    assert.equal(tested.code, 0)
    assert.match(tested.out, /Result: ACCEPTED/)
  })

  it('scaffolds a v4 defineCheck plugin with --check and runs its test', async () => {
    const res = await runCli(['--plugin', 'sender_check', '--check', '--configs', root])
    assert.equal(res.code, 0)
    assert.match(res.out, /v4 native check/)

    const pluginFile = path.join(root, 'plugins', 'sender_check.ts')
    const testFile = path.join(root, 'test', 'sender_check.test.ts')
    assert.match(fs.readFileSync(pluginFile, 'utf8'), /defineCheck/)

    runGeneratedTest(root, testFile)
  })

  it('scaffolds a v3 legacy JS plugin with --legacy and runs it through haraka -t', async () => {
    const res = await runCli(['-p', 'data.legacy-one', '--legacy', '-c', root])
    assert.equal(res.code, 0)
    assert.match(res.out, /legacy v3 JS/)

    const pluginFile = path.join(root, 'plugins', 'data.legacy-one.js')
    const testFile = path.join(root, 'test', 'data.legacy-one.test.js')
    const docFile = path.join(root, 'docs', 'plugins', 'data.legacy-one.md')
    assert.ok(fs.existsSync(pluginFile))
    assert.ok(fs.existsSync(testFile))
    assert.ok(fs.existsSync(docFile))

    const src = fs.readFileSync(pluginFile, 'utf8')
    assert.match(src, /exports\.register = function/)
    assert.match(src, /exports\.load_data_legacy_one_ini = function/)
    assert.match(src, /this\.register_hook\('mail', 'check_mail_from'\)/)

    // Generated legacy test passes
    runGeneratedTest(root, testFile)

    // And haraka -t runs the scaffolded legacy plugin directly
    const tested = await runCli(['-t', 'data.legacy-one', '-c', root])
    assert.equal(tested.code, 0)
    assert.match(tested.out, /Result: ACCEPTED/)
  })

  it('refuses to overwrite existing files unless --force is passed', async () => {
    assert.equal((await runCli(['-p', 'dup', '-c', root])).code, 0)
    const pluginFile = path.join(root, 'plugins', 'dup.ts')
    fs.writeFileSync(pluginFile, '// sentinel\n')

    const denied = await runCli(['-p', 'dup', '-c', root])
    assert.equal(denied.code, 1)
    assert.match(denied.err, /file exists/)
    assert.equal(fs.readFileSync(pluginFile, 'utf8'), '// sentinel\n')

    const forced = await runCli(['-p', 'dup', '-c', root, '--force'])
    assert.equal(forced.code, 0)
    assert.match(fs.readFileSync(pluginFile, 'utf8'), /definePlugin/)
  })

  it('resolves install root when -c points to <dir>/config and rejects bad CLI usage', async () => {
    const cfgDir = path.join(root, 'config')
    fs.mkdirSync(cfgDir, { recursive: true })
    assert.equal((await runCli(['-c', cfgDir, '-p', 'from_cfg'])).code, 0)
    assert.ok(fs.existsSync(path.join(root, 'plugins', 'from_cfg.ts')))

    // Multiple -p flags in one invocation
    const multi = await runCli(['-p', 'alpha', '-p', 'beta', '-c', root])
    assert.equal(multi.code, 0)
    assert.ok(fs.existsSync(path.join(root, 'plugins', 'alpha.ts')))
    assert.ok(fs.existsSync(path.join(root, 'plugins', 'beta.ts')))

    // Traversal through CLI returns exit 2 and creates nothing
    const bad = await runCli(['--plugin=../escape', '-c', root])
    assert.equal(bad.code, 2)
    assert.match(bad.err, /path separators/)

    // Missing name or unknown flag returns exit 2; --help returns 0
    const help = await runCli(['--plugin=x', '--help'])
    assert.equal(help.code, 0)
    assert.match(help.out, /usage: haraka -p/)

    const out: string[] = []
    const err: string[] = []
    assert.equal(runPluginCli(['--unknown'], { out: (t) => void out.push(t), err: (t) => void err.push(t) }), 2)
    assert.equal(runPluginCli(['-c', root], { out: (t) => void out.push(t), err: (t) => void err.push(t) }), 2)
    assert.match(err.join(''), /requires a plugin name/)

    // Direct scaffoldPlugin helper with tmpdir works cleanly
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-scaffold-'))
    try {
      const r = scaffoldPlugin({ name: 'direct_one', root: tmp }, { out: () => {}, err: () => {} })
      assert.equal(r.code, 0)
      assert.equal(r.files.length, 3)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
