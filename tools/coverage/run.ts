import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadCoverageConfig, moduleDirs, sourceFiles, type CoverageConfig } from './config.ts'
import { checkFull, checkGroups, formatResults } from './gate.ts'
import { formatIgnores, scanIgnores } from './ignores.ts'
import { parseLcov } from './lcov.ts'
import { runInherit, type Runner, type Writer } from '../lib/process.ts'

const BLOCKING_STDIO = fileURLToPath(new URL('./blocking-stdio.ts', import.meta.url))
const TEST_SETUP = fileURLToPath(new URL('../test-setup.ts', import.meta.url))

export function nodeTestArgs(config: CoverageConfig, lcovFile: string, tests = config.tests): string[] {
  return [
    '--test',
    `--test-global-setup=${TEST_SETUP}`,
    '--experimental-test-coverage',
    ...config.include.map((g) => `--test-coverage-include=${g}`),
    ...config.exclude.map((g) => `--test-coverage-exclude=${g}`),
    `--test-coverage-lines=${config.threshold.lines}`,
    `--test-coverage-branches=${config.threshold.branches}`,
    `--test-coverage-functions=${config.threshold.functions}`,
    ...(config.testTimeoutMs === undefined ? [] : [`--test-timeout=${config.testTimeoutMs}`]),
    `--import=${BLOCKING_STDIO}`,
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=lcov',
    `--test-reporter-destination=${lcovFile}`,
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

/** Runs `fn` with every Node descendant loading the kill guard, which writes to `report`. */
export async function withKillGuard<T>(report: string, fn: () => Promise<T>): Promise<T> {
  const saved = { NODE_OPTIONS: process.env.NODE_OPTIONS, HARAKA_KILL_GUARD: process.env.HARAKA_KILL_GUARD }
  // quoted: NODE_OPTIONS splits on spaces, and a checkout path may hold one
  process.env.NODE_OPTIONS = `${saved.NODE_OPTIONS ?? ''} --import="${GUARD}"`.trim()
  process.env.HARAKA_KILL_GUARD = report
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

export async function main(argv: string[], run: Runner = runInherit, out: Writer = process.stdout): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string', default: 'coverage.config.json' },
      lcov: { type: 'string', default: 'coverage/lcov.info' },
    },
  })
  const config = loadCoverageConfig(values.config)
  fs.mkdirSync(path.dirname(values.lcov), { recursive: true })
  fs.rmSync(values.lcov, { force: true })
  const tests = positionals.length ? positionals : config.tests
  const guardReport = `${values.lcov}.sigkill`
  fs.rmSync(guardReport, { force: true })
  const testExit = await withKillGuard(guardReport, () =>
    run(process.execPath, nodeTestArgs(config, values.lcov, tests)),
  )
  const killed = fs.existsSync(guardReport) ? fs.readFileSync(guardReport, 'utf8') : ''
  if (killed) {
    out.write(
      `\ncoverage gate: FAILED: a test SIGKILLed a child that inherited NODE_V8_COVERAGE (strip it, decision N7):\n${killed}`,
    )
    return 1
  }
  if (!fs.existsSync(values.lcov)) {
    out.write(`coverage gate: no lcov report at ${values.lcov}\n`)
    return testExit || 1
  }
  const report = gate(config, fs.readFileSync(values.lcov, 'utf8'), process.cwd(), positionals.length === 0)
  out.write(`\n${report.text}\n`)
  return testExit || (report.ok ? 0 : 1)
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
