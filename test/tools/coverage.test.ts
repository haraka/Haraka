import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  moduleDirs,
  parseCoverageConfig,
  sourceFiles,
  loadCoverageConfig,
  type CoverageConfig,
} from '../../tools/coverage/config.ts'
import { parseLcov, percent } from '../../tools/coverage/lcov.ts'
import { checkFull, checkGroups, formatResults, groupOf } from '../../tools/coverage/gate.ts'
import { findIgnores, formatIgnores } from '../../tools/coverage/ignores.ts'
import { mergeRaw, trimRaw } from '../../tools/coverage/merge.ts'
import { gate, main, nodeTestArgs } from '../../tools/coverage/run.ts'
import { Sink, tmpDir, writeTree } from '../support/tmp.ts'

const config: CoverageConfig = {
  tests: ['test/**/*.test.ts'],
  include: ['packages/*/*/src/**/*.ts', 'plugins/*/src/**/*.ts', 'tools/**/*.ts'],
  exclude: ['**/*.test.ts'],
  threshold: { lines: 95, branches: 95, functions: 95 },
  full: ['packages/protocols/smtp/src/**', 'packages/protocols/imap/src/framer/**'],
}

const record = (file: string, lines: [number, number], branches: [number, number], fns: [number, number]) =>
  [
    `SF:${file}`,
    `FNF:${fns[0]}`,
    `FNH:${fns[1]}`,
    `LF:${lines[0]}`,
    `LH:${lines[1]}`,
    `BRF:${branches[0]}`,
    `BRH:${branches[1]}`,
    'end_of_record',
  ].join('\n')

describe('coverage config', () => {
  it('accepts the repo config', () => {
    const repo = loadCoverageConfig()
    assert.ok(repo.include.includes('packages/*/*/src/**/*.ts'))
    assert.equal(repo.threshold.lines, 95)
  })

  it('rejects a list that is not strings and a threshold out of range', () => {
    assert.throws(() => parseCoverageConfig(JSON.stringify({ ...config, include: [1] })), /"include" must be an array/)
    assert.throws(
      () => parseCoverageConfig(JSON.stringify({ ...config, threshold: { lines: 101, branches: 1, functions: 1 } })),
      /threshold.lines/,
    )
    assert.throws(() => parseCoverageConfig(JSON.stringify({ ...config, threshold: undefined })), /threshold.lines/)
    assert.throws(() => parseCoverageConfig(JSON.stringify({ ...config, testTimeoutMs: 0 })), /testTimeoutMs/)
    assert.equal(parseCoverageConfig(JSON.stringify({ ...config, testTimeoutMs: 5 })).testTimeoutMs, 5)
  })

  it('lists included files minus excluded ones', () => {
    const dir = tmpDir('cov')
    writeTree(dir, {
      'packages/g/a/src/x.ts': '',
      'packages/g/a/src/x.test.ts': '',
      'plugins/b/src/y.ts': '',
      'tools/t.ts': '',
      'other/o.ts': '',
    })
    assert.deepEqual(sourceFiles(config, dir), ['packages/g/a/src/x.ts', 'plugins/b/src/y.ts', 'tools/t.ts'])
  })
})

describe('lcov', () => {
  it('reads per-file totals relative to cwd and ignores lines outside a record', () => {
    const text = `TN:\nLF:9\n${record('/repo/packages/a/src/x.ts', [10, 9], [4, 3], [2, 2])}\n`
    const [file] = parseLcov(text, '/repo')
    assert.deepEqual(file, {
      file: 'packages/a/src/x.ts',
      lines: { found: 10, hit: 9 },
      branches: { found: 4, hit: 3 },
      functions: { found: 2, hit: 2 },
    })
  })

  it('treats nothing to cover as 100%', () => {
    assert.equal(percent({ found: 0, hit: 0 }), 100)
    assert.equal(percent({ found: 4, hit: 1 }), 25)
  })
})

describe('gate', () => {
  const files = parseLcov(
    [
      record('packages/protocols/smtp/src/engine.ts', [100, 100], [10, 10], [5, 5]),
      record('packages/kernel/core/src/kernel.ts', [100, 90], [10, 10], [5, 5]),
      record('tools/x.ts', [100, 99], [0, 0], [1, 1]),
    ].join('\n'),
  )

  it('groups by package and by top-level directory', () => {
    assert.equal(groupOf(path.join('packages', 'kernel', 'core', 'src', 'a.ts')), 'packages/kernel/core')
    assert.equal(groupOf(path.join('plugins', 'ban', 'src', 'a.ts')), 'plugins/ban')
    assert.equal(groupOf(path.join('tools', 'coverage', 'a.ts')), 'tools')
    assert.equal(groupOf('packages'), 'packages')
  })

  it('groups a module a package names in its # imports on its own, else by the package', () => {
    const modules = [path.join('packages', 'kernel', 'haraka', 'src', 'core')]
    assert.equal(groupOf(path.join(modules[0] as string, 'kernel.ts'), modules), modules[0])
    assert.equal(groupOf(path.join('packages', 'kernel', 'haraka', 'src', 'cli.ts'), modules), 'packages/kernel/haraka')
    assert.equal(
      groupOf(path.join('packages', 'kernel', 'haraka', 'src', 'core-x.ts'), modules),
      'packages/kernel/haraka',
    )
  })

  it('reads the module directories from the workspace package.json imports', () => {
    const dir = tmpDir('modules')
    writeTree(dir, {
      'package.json': JSON.stringify({ workspaces: ['packages/*/*'] }),
      'packages/kernel/haraka/package.json': JSON.stringify({
        imports: { '#core': './src/core/index.ts', '#core/*': './src/core/*.ts', '#x': './src/x.ts', '#n': 1 },
      }),
      'packages/kernel/smtp/package.json': '{}',
    })
    assert.deepEqual(moduleDirs(dir), [path.join('packages', 'kernel', 'haraka', 'src', 'core')])
  })

  it('fails a group below the threshold even when the total passes', () => {
    const groups = checkGroups(files, config)
    assert.deepEqual(
      groups.map((g) => [g.name, g.ok]),
      [
        ['packages/kernel/core', false],
        ['packages/protocols/smtp', true],
        ['tools', true],
      ],
    )
  })

  it('requires 100% on the full list and marks unmatched globs pending', () => {
    const [smtp, framer] = checkFull(files, config)
    assert.equal(smtp?.ok, true)
    assert.equal(smtp?.pending, false)
    assert.equal(framer?.pending, true)
    const failing = checkFull(files, { ...config, full: ['packages/kernel/core/src/**'] })
    assert.equal(failing[0]?.ok, false)
    const text = formatResults('t', [...checkFull(files, config), ...failing])
    assert.match(text, /^ok .*packages\/protocols\/smtp/m)
    assert.match(text, /^pending .*framer/m)
    assert.match(text, /^FAIL .*packages\/kernel\/core/m)
  })
})

describe('node:coverage ignore comments', () => {
  it('counts ignore next and disable, not enable, and requires a WHY comment', () => {
    const text = [
      '// the socket error path needs a real kernel failure',
      '/* node:coverage ignore next */',
      'a()',
      '/* node:coverage ignore next 3 */ // platform-specific: only on Windows',
      '/* node:coverage disable */',
      '/* node:coverage enable */',
      'b()',
      '/* node:coverage ignore next */',
    ].join('\n')
    const found = findIgnores(text, 'f.ts')
    assert.deepEqual(
      found.map((d) => [d.line, d.directive, d.hasWhy]),
      [
        [2, 'ignore next', true],
        [4, 'ignore next 3', true],
        [5, 'disable', false],
        [8, 'ignore next', false],
      ],
    )
    assert.match(formatIgnores(found), /4 total, 2 without a WHY comment/)
    assert.match(formatIgnores(found), /FAIL f\.ts:5 disable/)
  })
})

describe('run', () => {
  it('builds the node --test command from the config', () => {
    const args = nodeTestArgs(config, { lcov: 'cov/lcov.info' })
    assert.equal(args[0], '--test')
    assert.ok(args.includes('--test-coverage-include=tools/**/*.ts'))
    assert.ok(args.includes('--test-coverage-exclude=**/*.test.ts'))
    assert.ok(args.includes('--test-coverage-branches=95'))
    assert.ok(args.includes('--test-reporter-destination=cov/lcov.info'))
    assert.equal(args.at(-1), 'test/**/*.test.ts')
    assert.ok(!args.some((a) => a.startsWith('--test-timeout')))
    assert.ok(!args.includes('--test-force-exit'))
    assert.ok(args.some((a) => /^--import=.*blocking-stdio\.ts$/.test(a)))
    assert.ok(args.some((a) => /^--test-global-setup=.*test-setup\.ts$/.test(a)))
    assert.ok(
      nodeTestArgs({ ...config, testTimeoutMs: 1000 }, { lcov: 'cov/lcov.info' }).includes('--test-timeout=1000'),
    )
  })

  it('a test process that exits at once still delivers everything it wrote to a pipe', async () => {
    const preload = path.join(import.meta.dirname, '../../tools/coverage/blocking-stdio.ts')
    const size = 4 * 1024 * 1024
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [`--import=${preload}`, '-e', `process.stdout.write('x'.repeat(${size})); process.exit(0)`],
      { maxBuffer: 2 * size },
    )
    assert.equal(stdout.length, size)
  })

  it('gates on the lcov report and the ignore scan', () => {
    const dir = tmpDir('gate')
    writeTree(dir, {
      'package.json': '{"workspaces":[]}',
      'packages/protocols/smtp/src/engine.ts': '/* node:coverage disable */\n',
      'tools/x.ts': '',
    })
    const lcov = record(path.join(dir, 'packages/protocols/smtp/src/engine.ts'), [10, 10], [2, 2], [1, 1])
    const report = gate(config, lcov, dir)
    assert.equal(report.ok, false)
    assert.match(report.text, /FAIL packages\/protocols\/smtp\/src\/engine\.ts:1 disable/)
    writeTree(dir, { 'packages/protocols/smtp/src/engine.ts': '' })
    assert.equal(gate(config, lcov, dir).ok, true)
  })

  it('on a full run, fails when a source file is missing from the report', () => {
    const dir = tmpDir('gate')
    writeTree(dir, {
      'package.json': '{"workspaces":[]}',
      'packages/protocols/smtp/src/engine.ts': '',
      'tools/x.ts': '',
    })
    const lcov = record(path.join(dir, 'packages/protocols/smtp/src/engine.ts'), [10, 10], [2, 2], [1, 1])
    const report = gate(config, lcov, dir, true)
    assert.equal(report.ok, false)
    assert.match(report.text, /missing from the coverage report \(1\):\ntools\/x\.ts/)
    assert.equal(gate(config, '', dir, true).ok, false)
    const both = `${lcov}\n${record(path.join(dir, 'tools/x.ts'), [1, 1], [0, 0], [1, 1])}`
    assert.equal(gate(config, both, dir, true).ok, true)
  })

  it('runs node --test, then the gate, and returns the worst exit code', async () => {
    const dir = tmpDir('main')
    const cfgFile = path.join(dir, 'coverage.config.json')
    fs.writeFileSync(cfgFile, JSON.stringify({ ...config, include: ['tools/coverage/lcov.ts'], full: [] }))
    const lcov = path.join(dir, 'out', 'lcov.info')
    const calls: string[][] = []
    const out = new Sink()
    const exit = await main(
      ['--config', cfgFile, '--lcov', lcov, 'test/one.test.ts'],
      async (_cmd, args) => {
        calls.push(args)
        fs.writeFileSync(lcov, record(path.resolve('tools/coverage/lcov.ts'), [1, 1], [0, 0], [1, 1]))
        return 0
      },
      out,
    )
    assert.equal(exit, 0)
    assert.equal(calls[0]?.at(-1), 'test/one.test.ts')
    assert.match(out.text, /coverage gate: ok/)
  })

  it('fails when a test SIGKILLed a child that inherited NODE_V8_COVERAGE', async () => {
    const dir = tmpDir('main')
    const cfgFile = path.join(dir, 'coverage.config.json')
    fs.writeFileSync(cfgFile, JSON.stringify({ ...config, include: ['tools/coverage/lcov.ts'], full: [] }))
    const lcov = path.join(dir, 'lcov.info')
    const out = new Sink()
    const exit = await main(
      ['--config', cfgFile, '--lcov', lcov, 'test/one.test.ts'],
      async () => {
        fs.writeFileSync(lcov, record(path.resolve('tools/coverage/lcov.ts'), [1, 1], [0, 0], [1, 1]))
        fs.writeFileSync(process.env.HARAKA_KILL_GUARD as string, 'SIGKILL to spawn(node)\n')
        return 0
      },
      out,
    )
    assert.equal(exit, 1)
    assert.match(out.text, /a test SIGKILLed a child that inherited NODE_V8_COVERAGE[\s\S]*spawn\(node\)/)
  })

  it('fails when the test run leaves no lcov report', async () => {
    const dir = tmpDir('main')
    const cfgFile = path.join(dir, 'coverage.config.json')
    fs.writeFileSync(cfgFile, JSON.stringify(config))
    const out = new Sink()
    const exit = await main(['--config', cfgFile, '--lcov', path.join(dir, 'lcov.info')], async () => 0, out)
    assert.equal(exit, 1)
    assert.match(out.text, /no lcov report/)
  })
})

describe('sharded coverage', () => {
  const run = path.join(import.meta.dirname, '../../tools/coverage/run.ts')
  const node = (cwd: string, args: string[]) =>
    // without NODE_TEST_CONTEXT, which this runner sets, the child runs as a node --test of its own
    promisify(execFile)(process.execPath, args, {
      cwd,
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      maxBuffer: 64 * 2 ** 20,
    }).then(
      ({ stdout }) => ({ code: 0, out: stdout }),
      (err: { code: number; stdout: string; stderr: string }) => ({ code: err.code, out: err.stdout + err.stderr }),
    )

  /** a checkout whose two test files each take one side of a branch in a 100%-list file */
  function checkout(): string {
    const dir = tmpDir('shards')
    writeTree(dir, {
      'package.json': '{"workspaces":[]}',
      'coverage.config.json': JSON.stringify({
        tests: ['t*.test.mjs'],
        include: ['src/**/*.ts'],
        exclude: [],
        threshold: { lines: 95, branches: 95, functions: 95 },
        full: ['src/**'],
      }),
      'src/sign.ts': "export const sign = (n: number) => {\n  if (n < 0) return 'neg'\n  return 'pos'\n}\n",
      't1.test.mjs':
        "import { test } from 'node:test'\nimport { sign } from './src/sign.ts'\ntest('neg', () => sign(-1))\n",
      't2.test.mjs':
        "import { test } from 'node:test'\nimport { sign } from './src/sign.ts'\ntest('pos', () => sign(1))\n",
    })
    return dir
  }

  it('the merged shards report what one run reports, and pass the gate', async () => {
    const dir = checkout()
    assert.equal((await node(dir, [run, '--lcov', 'whole.info'])).code, 0)
    for (const shard of ['1/2', '2/2']) {
      assert.equal((await node(dir, [run, '--shard', shard, '--raw', `raw/${shard[0]}`])).code, 0)
    }
    assert.equal((await node(dir, ['--expose-internals', run, '--merge', 'raw', '--lcov', 'merged.info'])).code, 0)
    const merged = fs.readFileSync(path.join(dir, 'merged.info'), 'utf8')
    assert.match(merged, /^LH:4$/m)
    assert.equal(merged, fs.readFileSync(path.join(dir, 'whole.info'), 'utf8'))
  })

  it('a line no shard runs fails the merged gate', async () => {
    const dir = checkout()
    writeTree(dir, {
      't2.test.mjs': "import { test } from 'node:test'\nimport './src/sign.ts'\ntest('none', () => {})\n",
    })
    for (const shard of ['1/2', '2/2']) await node(dir, [run, '--shard', shard, '--raw', `raw/${shard[0]}`])
    const merge = await node(dir, ['--expose-internals', run, '--merge', 'raw', '--lcov', 'merged.info'])
    assert.equal(merge.code, 1)
    assert.match(merge.out, /^FAIL .*src\/\*\* \(1 files\)$/m)
    assert.match(fs.readFileSync(path.join(dir, 'merged.info'), 'utf8'), /^LH:3$/m)
  })

  it('merging needs node --expose-internals', () => {
    const dir = checkout()
    const cfg = loadCoverageConfig(path.join(dir, 'coverage.config.json'))
    assert.throws(() => mergeRaw(path.join(dir, 'raw'), cfg, dir), /needs node --expose-internals/)
  })

  it('a shard keeps only the checkout scripts of each V8 coverage file, and an empty file fails the merge', async () => {
    const dir = fs.realpathSync(checkout())
    const root = pathToFileURL(dir).href
    const name = 'coverage-1-1700000000000-0.json'
    const result = [`${root}/src/sign.ts`, `${root}/node_modules/x/i.js`, 'node:fs', 'file:///elsewhere/y.js']
    writeTree(dir, {
      [`raw/1/${name}`]: JSON.stringify({
        result: result.map((url) => ({ url, functions: [] })),
        'source-map-cache': {},
      }),
      'raw/2/coverage-2-1700000000000-0.json': '',
      'raw/2/other.json': '{',
    })
    trimRaw(path.join(dir, 'raw'), dir)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'raw/1', name), 'utf8')), {
      result: [{ url: `${root}/src/sign.ts`, functions: [] }],
    })
    assert.equal(fs.readFileSync(path.join(dir, 'raw/2/coverage-2-1700000000000-0.json'), 'utf8'), '')
    const merge = await node(dir, ['--expose-internals', run, '--merge', 'raw'])
    assert.equal(merge.code, 1)
    assert.match(merge.out, /coverage file is empty: raw\/2\/coverage-2-1700000000000-0\.json/)
  })

  it('without coverage, a shard runs its tests alone', async () => {
    const calls: string[][] = []
    const exit = await main(['--no-coverage', '--shard', '2/4'], async (_cmd, args) => {
      calls.push(args)
      return 3
    })
    assert.equal(exit, 3)
    assert.ok(calls[0]?.includes('--test-shard=2/4'))
    assert.ok(!calls[0]?.some((a) => a.startsWith('--test-coverage') || a === '--experimental-test-coverage'))
  })
})
