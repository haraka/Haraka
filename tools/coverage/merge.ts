import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { CoverageConfig } from './config.ts'

/** node's name for the V8 coverage file of one process */
const RAW_FILE = /^coverage-\d+-\d{13}-\d+\.json$/

const rawFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => RAW_FILE.test(path.basename(f)))
    .sort()
    .map((f) => path.join(dir, f))

/**
 * Keeps only the checkout's own scripts in each V8 coverage file under `dir`: node's report reads no other, and the rest
 * (node_modules, node: builtins, source map caches) is most of each file.
 */
export function trimRaw(dir: string, cwd = process.cwd()): void {
  const root = `${pathToFileURL(cwd).href}/`
  for (const file of rawFiles(dir)) {
    const text = fs.readFileSync(file, 'utf8')
    // a SIGKILLed process leaves an empty file; it stays empty, so the merge fails on it as node's report does
    if (text === '') continue
    const { result } = JSON.parse(text) as { result: { url: string }[] }
    const own = result.filter((s) => s.url.startsWith(root) && !s.url.includes('/node_modules/'))
    fs.writeFileSync(file, JSON.stringify({ result: own }))
  }
}

/** node's TestCoverage (lib/internal/test_runner/coverage.js), the part used here */
interface NodeCoverage {
  getCoverageFromDirectory(): unknown[]
  mergeCoverage(merged: Map<string, unknown>, coverage: unknown): void
  mapCoverageWithSourceMap(coverage: unknown): unknown
  summary(): unknown
}

interface NodeInternals {
  TestCoverage: new (dir: string, original: undefined, options: object) => NodeCoverage
  LcovReporter: new () => { write(event: object): void; read(): Buffer | null }
}

function internals(): NodeInternals {
  const require = createRequire(import.meta.url)
  try {
    return {
      TestCoverage: require('internal/test_runner/coverage').TestCoverage,
      LcovReporter: require('internal/test_runner/reporter/lcov'),
    }
  } catch (err) {
    throw new Error('merging coverage needs node --expose-internals', { cause: err })
  }
}

/**
 * The lcov report of one node:test run whose processes wrote the V8 coverage files under `dir`, in any subdirectory
 * (one per shard). Node's own merge and report code computes it, so the numbers are those of one unsharded run.
 */
export function mergeRaw(dir: string, config: CoverageConfig, cwd = process.cwd()): string {
  const { TestCoverage, LcovReporter } = internals()
  // the options node:test passes from its command line; the runs had no --enable-source-maps
  const coverage = new TestCoverage(dir, undefined, {
    cwd,
    coverageIncludeGlobs: config.include,
    coverageExcludeGlobs: config.exclude,
    sourceMaps: false,
  })
  // node reads the files of one directory; this reads those of every subdirectory, each the way node does
  coverage.getCoverageFromDirectory = () => {
    const merged = new Map<string, unknown>()
    for (const file of rawFiles(dir)) {
      const text = fs.readFileSync(file, 'utf8')
      if (text === '') throw new Error(`coverage file is empty: ${file}`)
      coverage.mergeCoverage(merged, coverage.mapCoverageWithSourceMap(JSON.parse(text)))
    }
    return [...merged.values()]
  }
  const reporter = new LcovReporter()
  reporter.write({ type: 'test:coverage', data: { summary: coverage.summary() } })
  return String(reporter.read() ?? '')
}
