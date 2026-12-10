import fs from 'node:fs'
import path from 'node:path'

export interface Thresholds {
  lines: number
  branches: number
  functions: number
}

export interface CoverageConfig {
  tests: string[]
  include: string[]
  exclude: string[]
  threshold: Thresholds
  full: string[]
  /** Per-test timeout passed to node:test, so a hung test fails the run instead of stalling CI. */
  testTimeoutMs?: number
}

const listKeys = ['tests', 'include', 'exclude', 'full'] as const
const metrics = ['lines', 'branches', 'functions'] as const

export function parseCoverageConfig(text: string): CoverageConfig {
  const raw = JSON.parse(text) as Record<string, unknown>
  for (const key of listKeys) {
    const value = raw[key]
    if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
      throw new Error(`coverage config: "${key}" must be an array of glob strings`)
    }
  }
  const threshold = raw.threshold as Record<string, unknown> | undefined
  for (const m of metrics) {
    const v = threshold?.[m]
    if (typeof v !== 'number' || v < 0 || v > 100) throw new Error(`coverage config: "threshold.${m}" must be 0-100`)
  }
  const timeout = raw.testTimeoutMs
  if (timeout !== undefined && (typeof timeout !== 'number' || timeout <= 0)) {
    throw new Error('coverage config: "testTimeoutMs" must be a positive number')
  }
  return raw as unknown as CoverageConfig
}

export function loadCoverageConfig(file = 'coverage.config.json'): CoverageConfig {
  return parseCoverageConfig(fs.readFileSync(file, 'utf8'))
}

export const matchesAny = (file: string, globs: string[]): boolean => globs.some((g) => path.matchesGlob(file, g))

/** every file the gate measures, relative to cwd and sorted */
export function sourceFiles(config: CoverageConfig, cwd = process.cwd()): string[] {
  return fs
    .globSync(config.include, { cwd })
    .filter((f) => !matchesAny(f, config.exclude))
    .sort()
}
