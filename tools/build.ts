import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInherit, type Runner } from './lib/process.ts'
import { workspaceDirs } from './lib/workspaces.ts'

// resolved from here: a package's prepack runs this build in the package directory
const tsc = path.join(path.dirname(fileURLToPath(import.meta.resolve('typescript/package.json'))), 'bin', 'tsc')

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
    try {
      await import(pathToFileURL(path.resolve(dir, 'dist', 'index.js')).href)
    } catch (err) {
      failures.push(`${name}: dist/index.js does not load: ${(err as Error).message}`)
    }
  }
  return failures
}

if (import.meta.main) {
  const failures = await build()
  for (const f of failures) process.stderr.write(`build: ${f}\n`)
  process.exitCode = failures.length ? 1 : 0
}
