import path from 'node:path'
import type { CoverageConfig, Thresholds } from './config.ts'
import { percent, type Counts, type FileCoverage } from './lcov.ts'

export interface GroupResult {
  name: string
  files: number
  lines: number
  branches: number
  functions: number
  required: Thresholds
  ok: boolean
}

const metrics = ['lines', 'branches', 'functions'] as const

/**
 * The package directory (`packages/<group>/<name>`, `plugins/<name>`) for package sources, else the top-level directory.
 * A file of one of the `modules` (directories a package names in its `#` imports) is in that module's group instead.
 */
export function groupOf(file: string, modules: readonly string[] = []): string {
  const module = modules.find((m) => file.startsWith(`${m}${path.sep}`))
  if (module) return module
  const parts = file.split(path.sep)
  const depth = { packages: 3, plugins: 2 }[parts[0] as string] ?? 1
  return parts.length > depth ? parts.slice(0, depth).join('/') : (parts[0] as string)
}

function summarise(name: string, files: FileCoverage[], required: Thresholds): GroupResult {
  const sum = (m: (typeof metrics)[number]): Counts =>
    files.reduce((acc, f) => ({ found: acc.found + f[m].found, hit: acc.hit + f[m].hit }), { found: 0, hit: 0 })
  const result = { name, files: files.length, required, ok: true, lines: 0, branches: 0, functions: 0 }
  for (const m of metrics) {
    result[m] = percent(sum(m))
    if (result[m] < required[m]) result.ok = false
  }
  return result
}

/** each package and each tooling directory must meet the threshold on its own */
export function checkGroups(
  files: FileCoverage[],
  config: CoverageConfig,
  modules: readonly string[] = [],
): GroupResult[] {
  const groups = Map.groupBy(files, (f) => groupOf(f.file, modules))
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, list]) => summarise(name, list, config.threshold))
}

export interface FullResult extends GroupResult {
  pending: boolean
}

const hundred: Thresholds = { lines: 100, branches: 100, functions: 100 }

/** every `full` glob must be at 100%; a glob that matches no measured file yet is pending */
export function checkFull(files: FileCoverage[], config: CoverageConfig): FullResult[] {
  return config.full.map((glob) => {
    const matched = files.filter((f) => path.matchesGlob(f.file, glob))
    return { ...summarise(glob, matched, hundred), pending: matched.length === 0 }
  })
}

const pct = (n: number) => n.toFixed(2).padStart(6)

export function formatResults(title: string, results: (GroupResult & { pending?: boolean })[]): string {
  const rows = results.map((r) => {
    const status = r.pending ? 'pending' : r.ok ? 'ok' : 'FAIL'
    return `${status.padEnd(7)} ${pct(r.lines)} ${pct(r.branches)} ${pct(r.functions)}  ${r.name} (${r.files} files)`
  })
  return [`${title}`, `status   lines branch  funcs`, ...rows].join('\n')
}
