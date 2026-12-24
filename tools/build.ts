import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInherit, type Runner } from './lib/process.ts'
import { workspaceDirs } from './lib/workspaces.ts'

// resolved from here: a package's prepack runs this build in the package directory
const tsc = path.join(path.dirname(fileURLToPath(import.meta.resolve('typescript/package.json'))), 'bin', 'tsc')

/**
 * Imports an emitted entry in a process of its own and returns why it failed, or null. Packages share one module
 * registry otherwise: the second package would meet the first one's `defineNamespace` calls twice.
 */
function loadEntry(file: string): string | null {
  const script = `try { await import(${JSON.stringify(pathToFileURL(file).href)}) } catch (e) { process.stderr.write(String(e?.message ?? e)); process.exit(1) }`
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  return run.status === 0 ? null : run.stderr.trim()
}

/**
 * Emits .js + .d.ts into each workspace package's dist/ (published packages cannot ship .ts: Node will not strip types
 * under node_modules), runs a package's `build:ui` script (the browser app it ships in ui-dist/), then imports every
 * emitted entry so a broken emit fails here.
 */
export async function build(dirs = workspaceDirs(), run: Runner = runInherit): Promise<string[]> {
  const failures: string[] = []
  for (const dir of dirs) {
    const name = path.basename(dir)
    const config = path.join(dir, 'tsconfig.build.json')
    if (!fs.existsSync(config)) continue
    fs.rmSync(path.join(dir, 'dist'), { recursive: true, force: true })
    if ((await run(process.execPath, [tsc, '-p', config])) !== 0) {
      failures.push(`${name}: tsc failed`)
      continue
    }
    const { scripts } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    if (scripts?.['build:ui'] && (await run('npm', ['run', 'build:ui', '--prefix', dir])) !== 0)
      failures.push(`${name}: build:ui failed`)
    const loaded = loadEntry(path.resolve(dir, 'dist', 'index.js'))
    if (loaded !== null) failures.push(`${name}: dist/index.js does not load: ${loaded}`)
  }
  return failures
}

if (import.meta.main) {
  const failures = await build()
  for (const f of failures) process.stderr.write(`build: ${f}\n`)
  process.exitCode = failures.length ? 1 : 0
}
