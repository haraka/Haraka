import fs from 'node:fs'
import path from 'node:path'
import { build } from './build.ts'
import { type JsonValue, rewriteTree } from './dist-stage.ts'
import { runInherit, type Runner } from './lib/process.ts'

/**
 * The npm `prepack`, `postpack` and `postpublish` of every workspace package, run by npm in the package directory.
 * prepack builds `dist/` (tools/build.ts) and rewrites package.json into the published manifest; the lifecycle after it
 * puts the workspace manifest back, so the workspace keeps running from `src/`. The build is tsc: type stripping emits
 * no `.d.ts` and leaves the `.ts` extension in relative import specifiers, which tsc rewrites to `.js`.
 */

const BACKUP = 'package.json.prepack'

type Manifest = Record<string, JsonValue>

/**
 * The published manifest: entry points and package-internal `#` imports in `dist/`, and each `*` dependency and peer
 * dependency pinned to the lockstep version. Only workspace packages are `*` dependencies (test/package-split.test.ts),
 * so the spec finds them also where a name is changed for the pack (the GitHub Packages copy renames `haraka` to
 * `@haraka/haraka`).
 */
export function packedManifest(pkg: Manifest): Manifest {
  const out: Manifest = { ...pkg }
  for (const key of ['exports', 'imports', 'bin'] as const) if (pkg[key] !== undefined) out[key] = rewriteTree(pkg[key])
  const exports = out.exports as Manifest | string | undefined
  const main = typeof exports === 'string' ? exports : exports?.['.']
  if (typeof main === 'string') {
    out.main = main
    out.types = main.replace(/\.js$/, '.d.ts')
  }
  for (const key of ['dependencies', 'peerDependencies'] as const) {
    const deps = pkg[key] as Record<string, string> | undefined
    if (deps)
      out[key] = Object.fromEntries(
        Object.entries(deps).map(([name, spec]) => [name, spec === '*' ? (pkg.version as string) : spec]),
      )
  }
  return out
}

/** Puts back the workspace manifest a prepack saved, if there is one. */
export function restore(dir: string): void {
  const backup = path.join(dir, BACKUP)
  if (fs.existsSync(backup)) fs.renameSync(backup, path.join(dir, 'package.json'))
}

export async function prepack(dir: string, run: Runner = runInherit): Promise<void> {
  // a publish that failed after its prepack left the published manifest in place
  restore(dir)
  const failures = await build([dir], run)
  if (failures.length) throw new Error(failures.join('\n'))
  const file = path.join(dir, 'package.json')
  const text = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(path.join(dir, BACKUP), text)
  // npm reads every workspace's package.json; a rename leaves no half-written one for a pack running beside this one
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(packedManifest(JSON.parse(text)), null, 2)}\n`)
  fs.renameSync(`${file}.tmp`, file)
}

/**
 * The lifecycle `event` npm runs for `command`. `npm publish` runs postpack before it re-reads package.json for the
 * registry metadata, so there the manifest goes back only at postpublish.
 */
export async function lifecycle(event: string, command: string, dir: string, run: Runner = runInherit): Promise<void> {
  if (event === 'prepack') await prepack(dir, run)
  else if (event === 'postpublish' || (event === 'postpack' && command !== 'publish')) restore(dir)
}

// npm runs it as the package's prepack, postpack and postpublish scripts, which the coverage run does not measure
/* node:coverage ignore next 3 */
if (import.meta.main) {
  await lifecycle(process.env.npm_lifecycle_event ?? '', process.env.npm_command ?? '', process.cwd())
}
