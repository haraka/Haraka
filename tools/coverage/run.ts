import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadCoverageConfig, moduleDirs, sourceFiles, type CoverageConfig } from './config.ts'
import { checkFull, checkGroups, formatResults } from './gate.ts'
import { formatIgnores, scanIgnores } from './ignores.ts'
import { parseLcov } from './lcov.ts'
import { mergeRaw, trimRaw } from './merge.ts'
import { runInherit, type Runner, type Writer } from '../lib/process.ts'

const BLOCKING_STDIO = fileURLToPath(new URL('./blocking-stdio.ts', import.meta.url))
const TEST_SETUP = fileURLToPath(new URL('../test-setup.ts', import.meta.url))

export interface TestRun {
  /** node's report and thresholds, written as lcov to this file */
  lcov?: string
  /** node's `--test-shard` value, `<index>/<total>` */
  shard?: string
}

export function nodeTestArgs(config: CoverageConfig, { lcov, shard }: TestRun = {}, tests = config.tests): string[] {
  return [
    '--test',
    `--test-global-setup=${TEST_SETUP}`,
    ...(lcov === undefined
      ? []
      : [
          '--experimental-test-coverage',
          ...config.include.map((g) => `--test-coverage-include=${g}`),
          ...config.exclude.map((g) => `--test-coverage-exclude=${g}`),
          `--test-coverage-lines=${config.threshold.lines}`,
          `--test-coverage-branches=${config.threshold.branches}`,
          `--test-coverage-functions=${config.threshold.functions}`,
        ]),
    ...(config.testTimeoutMs === undefined ? [] : [`--test-timeout=${config.testTimeoutMs}`]),
    ...(shard === undefined ? [] : [`--test-shard=${shard}`]),
    `--import=${BLOCKING_STDIO}`,
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    ...(lcov === undefined ? [] : ['--test-reporter=lcov', `--test-reporter-destination=${lcov}`]),
    ...tests,
  ]
}

export interface GateReport {
  ok: boolean
  text: string
}

/**
 * The checks node:test has no flag for: per-group thresholds, the 100% list and the ignore count. `requireAll` (a full
 * run): every source file must appear in the report. A report that lost files (an empty V8 coverage file from a killed
 * worker, seen 2026-11-28) otherwise passes with fewer groups.
 */
export function gate(config: CoverageConfig, lcovText: string, cwd = process.cwd(), requireAll = false): GateReport {
  const files = parseLcov(lcovText, cwd)
  const groups = checkGroups(files, config, moduleDirs(cwd))
  const full = checkFull(files, config)
  const sources = sourceFiles(config, cwd)
  const measured = new Set(files.map((f) => f.file))
  const unmeasured = requireAll ? sources.filter((f) => !measured.has(f)) : []
  const ignores = scanIgnores(sources.map((f) => path.join(cwd, f))).map((d) => ({
    ...d,
    file: path.relative(cwd, d.file),
  }))
  const ok =
    unmeasured.length === 0 && groups.every((g) => g.ok) && full.every((f) => f.ok) && ignores.every((d) => d.hasWhy)
  const text = [
    formatResults(`coverage per group (required ${JSON.stringify(config.threshold)})`, groups),
    formatResults('coverage of the 100% list', full),
    formatIgnores(ignores),
    ...(unmeasured.length
      ? [`missing from the coverage report (${unmeasured.length}):\n${unmeasured.join('\n')}`]
      : []),
    ok ? 'coverage gate: ok' : 'coverage gate: FAILED',
  ].join('\n\n')
  return { ok, text }
}

const GUARD = fileURLToPath(new URL('./kill-guard.ts', import.meta.url))

/** Runs `fn` with `vars` in process.env, which the processes it starts inherit. */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.entries(vars).map(([k]) => [k, process.env[k]] as const)
  Object.assign(process.env, vars)
  try {
    return await fn()
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

/** Runs `fn` with every Node descendant loading the kill guard, which writes to `report`. */
export function withKillGuard<T>(report: string, fn: () => Promise<T>): Promise<T> {
  // quoted: NODE_OPTIONS splits on spaces, and a checkout path may hold one
  const options = `${process.env.NODE_OPTIONS ?? ''} --import="${GUARD}"`.trim()
  return withEnv({ NODE_OPTIONS: options, HARAKA_KILL_GUARD: report }, fn)
}

/**
 * Without options: the whole suite with node's coverage report, then the gate. CI splits that in two: shards run
 * with `--shard <i>/<n> --raw <dir>`, keeping each process's V8 coverage, and `--merge <dir>` (under
 * `node --expose-internals`) reports and gates all of it. `--no-coverage` runs the tests alone.
 */
export async function main(argv: string[], run: Runner = runInherit, out: Writer = process.stdout): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string', default: 'coverage.config.json' },
      lcov: { type: 'string', default: 'coverage/lcov.info' },
      shard: { type: 'string' },
      raw: { type: 'string' },
      merge: { type: 'string' },
      'no-coverage': { type: 'boolean', default: false },
    },
  })
  const config = loadCoverageConfig(values.config)
  const tests = positionals.length ? positionals : config.tests
  const { shard } = values
  if (values['no-coverage']) return run(process.execPath, nodeTestArgs(config, { shard }, tests))

  fs.mkdirSync(path.dirname(values.lcov), { recursive: true })
  fs.rmSync(values.lcov, { force: true })
  const finish = (testExit: number, requireAll: boolean): number => {
    if (!fs.existsSync(values.lcov)) {
      out.write(`coverage gate: no lcov report at ${values.lcov}\n`)
      return testExit || 1
    }
    const report = gate(config, fs.readFileSync(values.lcov, 'utf8'), process.cwd(), requireAll)
    out.write(`\n${report.text}\n`)
    return testExit || (report.ok ? 0 : 1)
  }
  if (values.merge !== undefined) {
    fs.writeFileSync(values.lcov, mergeRaw(values.merge, config))
    return finish(0, true)
  }

  const guardReport = `${values.lcov}.sigkill`
  fs.rmSync(guardReport, { force: true })
  const raw = values.raw === undefined ? undefined : path.resolve(values.raw)
  if (raw !== undefined) {
    fs.rmSync(raw, { recursive: true, force: true })
    fs.mkdirSync(raw, { recursive: true })
  }
  const testExit = await withKillGuard(guardReport, () =>
    raw === undefined
      ? run(process.execPath, nodeTestArgs(config, { lcov: values.lcov, shard }, tests))
      : withEnv({ NODE_V8_COVERAGE: raw }, () => run(process.execPath, nodeTestArgs(config, { shard }, tests))),
  )
  const killed = fs.existsSync(guardReport) ? fs.readFileSync(guardReport, 'utf8') : ''
  if (killed) {
    out.write(
      `\ncoverage gate: FAILED: a test SIGKILLed a child that inherited NODE_V8_COVERAGE (strip it, decision N7):\n${killed}`,
    )
    return 1
  }
  if (raw !== undefined) {
    trimRaw(raw)
    return testExit
  }
  return finish(testExit, positionals.length === 0)
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
