import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { builtinModules } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import semver from 'semver'
import { workspaceDirs } from '../tools/lib/workspaces.ts'
import { tmpDir, writeTree } from './support/tmp.ts'

/**
 * The npm split (docs/plans/publishing.md): `haraka` is the MTA and reaches no package of the mailbox
 * suite; `haraka-suite` adds them. Every package `haraka` depends on, directly or not, imports (also type-only, for its
 * published .d.ts) only what its package.json declares, so the dependency closure is the import closure.
 */

const ROOT = path.join(import.meta.dirname, '..')

const SERVERS = ['haraka', 'haraka-suite']

/** The suite and the library only it uses: what `npm i haraka` must not install. */
const SUITE = new Set(['haraka-suite', '@haraka/sieve'])

/**
 * Add-ons build on haraka: the test kits for plugins, and the drivers haraka and haraka-suite load when a config selects
 * one and it is installed. They reach haraka and haraka-suite only through peerDependencies.
 */
const ADD_ONS = new Set(['@haraka/testing', '@haraka/v3-test-fixtures', '@haraka/postgres', '@haraka/otel'])

/** The names tools/deprecate-retired.sh deprecates, each with the package it moved into. */
function retired(): Map<string, string> {
  const script = fs.readFileSync(path.join(ROOT, 'tools', 'deprecate-retired.sh'), 'utf8')
  const list = /<<'EOF'\n([\s\S]*?)\nEOF\n/.exec(script)?.[1] ?? ''
  return new Map(list.split('\n').map((line) => line.split(' ') as [string, string]))
}

interface Pkg {
  readonly name: string
  readonly dir: string
  readonly dependencies: Readonly<Record<string, string>>
  /** Installed by the user beside the package: optional drivers. */
  readonly peerDependencies: Readonly<Record<string, string>>
}

function workspace(): Map<string, Pkg> {
  const out = new Map<string, Pkg>()
  const dirs = workspaceDirs(ROOT).map((dir) => path.join(ROOT, dir))
  for (const dir of dirs) {
    const file = path.join(dir, 'package.json')
    const pj = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Pkg> & { name: string }
    out.set(pj.name, {
      name: pj.name,
      dir,
      dependencies: pj.dependencies ?? {},
      peerDependencies: pj.peerDependencies ?? {},
    })
  }
  return out
}

function closure(pkgs: Map<string, Pkg>, from: string): Set<string> {
  const seen = new Set<string>()
  const walk = (name: string) => {
    if (seen.has(name) || !pkgs.has(name)) return
    seen.add(name)
    for (const dep of Object.keys(pkgs.get(name)?.dependencies ?? {})) walk(dep)
  }
  walk(from)
  return seen
}

const STATIC = /^\s*(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,]+?\s+from\s+)?['"]([^'"]+)['"]/gm
const DYNAMIC = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g

/** The package each import specifier of `file` names; relative paths, `#` imports and Node built-ins are left out. */
export function importedPackages(source: string): string[] {
  const specs = [...source.matchAll(STATIC), ...source.matchAll(DYNAMIC)].map((m) => m[1] as string)
  return specs
    .filter(
      (s) =>
        !s.startsWith('.') &&
        !s.startsWith('#') &&
        !s.startsWith('node:') &&
        !builtinModules.includes(s.split('/')[0] as string),
    )
    .map((s) => (s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : (s.split('/')[0] as string)))
}

/**
 * The TypeScript files git tracks in the repo's packages, tests and tools, relative to `root`: a local build (dist/,
 * ui-dist/) or an install (node_modules/) is no source.
 */
export function repoSources(root: string): string[] {
  const dirs = ['packages', 'test', 'tools', 'bench', 'conformance', 'examples']
  const tracked = execFileSync('git', ['ls-files', '-z', '--', ...dirs], { cwd: root, encoding: 'utf8' })
  return tracked.split('\0').filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
}

const sources = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .filter((f) => /\.tsx?$/.test(f))
        .map((f) => path.join(dir, f))
    : []

describe('the haraka / haraka-suite split', () => {
  const pkgs = workspace()
  const mta = closure(pkgs, 'haraka')

  it('haraka depends on no suite package, directly or through another package', () => {
    assert.deepEqual(
      [...mta].filter((n) => SUITE.has(n)),
      [],
    )
  })

  // the libraries haraka and haraka-suite depend on
  const libraries = new Set(
    SERVERS.flatMap((s) => Object.keys(pkgs.get(s)?.dependencies ?? {})).filter(
      (n) => pkgs.has(n) && !SERVERS.includes(n),
    ),
  )

  it('every workspace package is haraka, haraka-suite, a library of either, or an add-on', () => {
    const unplaced = [...pkgs.keys()].filter((n) => !SERVERS.includes(n) && !libraries.has(n) && !ADD_ONS.has(n))
    assert.deepEqual(unplaced, [])
  })

  it('a library haraka or haraka-suite depends on has no dependency or peer on either', () => {
    assert.ok(libraries.size > 0)
    const back = [...libraries].flatMap((n) => {
      const pkg = pkgs.get(n) as Pkg
      return SERVERS.filter((s) => s in pkg.dependencies || s in pkg.peerDependencies).map((s) => `${n}: ${s}`)
    })
    assert.deepEqual(back, [])
  })

  it('an add-on reaches haraka and haraka-suite only through peerDependencies', () => {
    const direct = [...ADD_ONS].flatMap((n) =>
      SERVERS.filter((s) => s in (pkgs.get(n)?.dependencies ?? {})).map((s) => `${n}: ${s}`),
    )
    assert.deepEqual(direct, [])
  })

  it('neither haraka nor haraka-suite installs pg', () => {
    const installs = new Set([...mta, ...closure(pkgs, 'haraka-suite')])
    assert.deepEqual(
      [...installs].filter((n) => 'pg' in (pkgs.get(n)?.dependencies ?? {})),
      [],
    )
  })

  it('reads only the sources git tracks: a stale local build cannot fail the retired-name check', () => {
    const root = tmpDir('package-split')
    writeTree(root, {
      'packages/kernel/a/src/index.ts': "import 'kept'\n",
      'packages/kernel/a/dist/index.d.ts': "import 'stale'\n",
      'packages/kernel/a/ui-dist/app.ts': "import 'stale'\n",
      'tools/x.ts': '',
    })
    execFileSync('git', ['init', '-q'], { cwd: root })
    execFileSync('git', ['add', 'packages/kernel/a/src', 'tools'], { cwd: root })
    assert.deepEqual(repoSources(root).sort(), ['packages/kernel/a/src/index.ts', 'tools/x.ts'])
  })

  it('a retired name is neither a workspace package nor imported; the package it moved into is published', () => {
    const files = repoSources(ROOT)
    const names = retired()
    assert.ok(names.size > 0)
    const imported = files.flatMap((file) =>
      importedPackages(fs.readFileSync(path.join(ROOT, file), 'utf8'))
        .filter((dep) => names.has(dep))
        .map((dep) => `${file}: ${dep}`),
    )
    assert.deepEqual(imported, [])
    for (const [name, into] of names) {
      assert.equal(pkgs.has(name), false, name)
      assert.ok(pkgs.has(into), `${name} moved into ${into}, which is no workspace package`)
    }
  })

  // changesets refuses a `*` range on a workspace at a prerelease version. A dependency is exact, so a published package
  // runs the library version it was tested with and changesets releases it again with each release of that library; a
  // peer range admits the next prerelease, so an add-on needs no release of its own for each haraka release.
  it('a workspace dependency names the current version exactly; a peer range admits it and its next prerelease', () => {
    const manifests = workspaceDirs(ROOT).map((dir) =>
      JSON.parse(fs.readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8')),
    )
    const versions = new Map<string, string>(manifests.map((m) => [m.name, m.version]))
    const wrong: string[] = []
    for (const m of manifests) {
      for (const key of ['dependencies', 'devDependencies'])
        for (const [dep, spec] of Object.entries<string>(m[key] ?? {}))
          if (versions.has(dep) && spec !== versions.get(dep)) wrong.push(`${m.name} ${key}: ${dep}@${spec}`)
      for (const [dep, spec] of Object.entries<string>(m.peerDependencies ?? {})) {
        const version = versions.get(dep)
        if (
          version &&
          !(semver.satisfies(version, spec) && semver.satisfies(semver.inc(version, 'prerelease') as string, spec))
        )
          wrong.push(`${m.name} peerDependencies: ${dep}@${spec}`)
      }
    }
    assert.deepEqual(wrong, [])
  })

  it('haraka and haraka-suite share a version (a changesets fixed group)', () => {
    const [haraka, suite] = ['haraka', 'haraka-suite'].map((name) =>
      JSON.parse(fs.readFileSync(path.join(pkgs.get(name)?.dir as string, 'package.json'), 'utf8')),
    )
    assert.equal(suite.version, haraka.version)
  })

  it("haraka's packages import only what they declare, type-only imports included", () => {
    const undeclared: string[] = []
    for (const name of mta) {
      const pkg = pkgs.get(name) as Pkg
      for (const file of sources(path.join(pkg.dir, 'src'))) {
        for (const dep of importedPackages(fs.readFileSync(file, 'utf8'))) {
          if (dep !== name && !(dep in pkg.dependencies) && !(dep in pkg.peerDependencies))
            undeclared.push(`${path.relative(ROOT, file)}: ${dep}`)
        }
      }
    }
    assert.deepEqual([...new Set(undeclared)], [])
  })

  /** Dependencies no package source imports, each kept for a reason a scan of the sources cannot see. */
  const UNIMPORTED = new Set([
    // v3 ran an install's plain plugins/ with Haraka's own dependencies in reach, so a local v3 plugin may require it
    // without declaring it
    'haraka: ipaddr.js',
  ])

  it('every package imports each of its dependencies; what only tests or a build use is a devDependency', () => {
    const unused: string[] = []
    for (const pkg of pkgs.values()) {
      const imported = new Set(
        sources(path.join(pkg.dir, 'src')).flatMap((file) => importedPackages(fs.readFileSync(file, 'utf8'))),
      )
      for (const dep of Object.keys(pkg.dependencies))
        if (!imported.has(dep) && !UNIMPORTED.has(`${pkg.name}: ${dep}`)) unused.push(`${pkg.name}: ${dep}`)
    }
    assert.deepEqual(unused, [])
  })

  it('reads static, re-exported, type-only and dynamic imports, not package-internal ones', () => {
    const source = [
      "import { a } from '@scope/a'",
      'import type {',
      '  B,',
      "} from '@scope/b/web'",
      "export * from 'pkg/sub'",
      "import 'side-effect'",
      "const m = await import('@scope/c')",
      "import fs from 'node:fs'",
      "import path from 'path'",
      "import { x } from './local.ts'",
      "import { k } from '#core'",
    ].join('\n')
    assert.deepEqual(importedPackages(source).sort(), ['@scope/a', '@scope/b', '@scope/c', 'pkg', 'side-effect'])
  })
})
