import fs from 'node:fs'
import path from 'node:path'
import { workspaceDirs } from './lib/workspaces.ts'

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue }

/** Rewrites `./src/...ts` (or `src/...ts`) paths in package `exports`/`bin` to `./dist/...js`. */
export function rewriteTarget(target: string): string {
  return target.replace(/^(\.\/)?src\/(.*)\.ts$/, '$1dist/$2.js')
}

export function rewriteTree(value: JsonValue): JsonValue {
  if (typeof value === 'string') return rewriteTarget(value)
  if (Array.isArray(value)) return value.map(rewriteTree)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const [k, v] of Object.entries(value)) out[k] = rewriteTree(v)
    return out
  }
  return value
}

export interface StageOptions {
  /** Workspace root (default `.`). */
  readonly root?: string
  /** Workspace directories relative to `root` (default `workspaceDirs(root)`). */
  readonly dirs?: readonly string[]
  /** Remove `src/`, `ui/`, `test/`, `e2e/`, `tsconfig*.json`, and `dist/` declaration/map files. Default true. */
  readonly prune?: boolean
}

export interface StageSummary {
  readonly packages: number
  readonly rewrittenExports: number
  readonly rewrittenImports: number
  readonly rewrittenBins: number
  readonly updatedBinLinks: number
}

const REMOVE_DIRS = ['src', 'ui', 'test', 'e2e', 'bench', 'docker'] as const
const REMOVE_FILES = ['tsconfig.json', 'tsconfig.build.json', '.gitignore', 'README.md'] as const

function removeBuildArtifacts(distDir: string): void {
  for (const entry of fs.readdirSync(distDir, { withFileTypes: true })) {
    const full = path.join(distDir, entry.name)
    if (entry.isDirectory()) removeBuildArtifacts(full)
    else if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.map')) fs.rmSync(full, { force: true })
  }
}

function relinkBin(root: string, pkgDir: string, pkgName: string, binName: string, target: string): boolean {
  const binFile = path.resolve(pkgDir, target)
  if (fs.existsSync(binFile)) fs.chmodSync(binFile, 0o755)
  const linkPath = path.join(root, 'node_modules', '.bin', binName)
  if (!fs.lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) return false
  const next = path.posix.join('..', pkgName, target.replace(/^\.\//, ''))
  fs.unlinkSync(linkPath)
  fs.symlinkSync(next, linkPath)
  return true
}

/**
 * Prepares a built workspace tree for compiled-JS runtime (e.g. inside the Docker `build` stage):
 * verifies every package's `dist/` exists, rewrites `package.json` `exports`, `imports` and `bin` from `./src/*.ts` to
 * `./dist/*.js`, updates `node_modules/.bin/*` symlinks, and optionally removes `src/` and non-runtime files so
 * Node cannot fall back to runtime TypeScript stripping.
 */
export function stageDist(opts: StageOptions = {}): StageSummary {
  const root = path.resolve(opts.root ?? '.')
  const dirs = opts.dirs ?? workspaceDirs(root)
  const prune = opts.prune ?? true
  let rewrittenExports = 0
  let rewrittenImports = 0
  let rewrittenBins = 0
  let updatedBinLinks = 0

  for (const rel of dirs) {
    const dir = path.resolve(root, rel)
    const pkgPath = path.join(dir, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, JsonValue>
    const distDir = path.join(dir, 'dist')
    if (!fs.existsSync(distDir)) throw new Error(`${rel}: missing dist/ (run npm run build first)`)

    let changed = false
    if (pkg.exports !== undefined) {
      const next = rewriteTree(pkg.exports)
      if (JSON.stringify(next) !== JSON.stringify(pkg.exports)) {
        pkg.exports = next
        rewrittenExports++
        changed = true
      }
    }
    if (pkg.imports !== undefined) {
      const next = rewriteTree(pkg.imports)
      if (JSON.stringify(next) !== JSON.stringify(pkg.imports)) {
        pkg.imports = next
        rewrittenImports++
        changed = true
      }
    }
    if (pkg.bin !== undefined) {
      const next = rewriteTree(pkg.bin)
      if (JSON.stringify(next) !== JSON.stringify(pkg.bin)) {
        pkg.bin = next
        rewrittenBins++
        changed = true
        const pkgName = typeof pkg.name === 'string' ? pkg.name : path.basename(dir)
        const bins: Record<string, string> =
          typeof next === 'string' ? { [path.basename(pkgName)]: next } : (next as Record<string, string>)
        for (const [binName, target] of Object.entries(bins)) {
          if (relinkBin(root, dir, pkgName, binName, target)) updatedBinLinks++
        }
      }
    }
    if (changed) fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)

    if (prune) {
      for (const d of REMOVE_DIRS) fs.rmSync(path.join(dir, d), { recursive: true, force: true })
      for (const f of REMOVE_FILES) fs.rmSync(path.join(dir, f), { force: true })
      removeBuildArtifacts(distDir)
    }
  }

  return { packages: dirs.length, rewrittenExports, rewrittenImports, rewrittenBins, updatedBinLinks }
}

// CLI entrypoint, invoked only in the Docker build stage or manual runs.
/* node:coverage ignore next 7 */
if (import.meta.main) {
  const prune = !process.argv.includes('--no-prune')
  const s = stageDist({ prune })
  process.stdout.write(
    `dist-stage: ${s.packages} packages, ${s.rewrittenExports} exports, ${s.rewrittenImports} imports, ${s.rewrittenBins} bins, ${s.updatedBinLinks} bin links\n`,
  )
}
