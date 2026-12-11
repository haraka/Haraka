import assert from 'node:assert/strict'
import { builtinModules } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { workspaceDirs } from '../tools/lib/workspaces.ts'

/**
 * The npm split (docs/plans/publishing.md): `haraka` is the MTA and reaches no package of the mailbox
 * suite; `haraka-suite` adds them. Every package `haraka` depends on, directly or not, imports (also type-only, for its
 * published .d.ts) only what its package.json declares, so the dependency closure is the import closure.
 */

const ROOT = path.join(import.meta.dirname, '..')

/** The suite's packages: what `npm i haraka` must not install. */
const SUITE = new Set([
  'haraka-suite',
  '@haraka/admin-ui',
  '@haraka/auth',
  '@haraka/autoconfig',
  '@haraka/blob-pack',
  '@haraka/bulk-events',
  '@haraka/bulk-inject',
  '@haraka/bundle',
  '@haraka/dav',
  '@haraka/deliver',
  '@haraka/groupware',
  '@haraka/imap',
  '@haraka/jmap',
  '@haraka/lists',
  '@haraka/managesieve',
  '@haraka/mcp',
  '@haraka/notify',
  '@haraka/onboard',
  '@haraka/otel',
  '@haraka/pop3',
  '@haraka/retention',
  '@haraka/search-fts5',
  '@haraka/sieve',
  '@haraka/store',
  '@haraka/store-sqlite',
  '@haraka/webmail',
])

/** Packages for tests of plugins: neither `haraka` nor the suite depends on them. */
const TEST_KITS = new Set(['@haraka/testing', '@haraka/v3-test-fixtures'])

/** Optional drivers: haraka and haraka-suite load one only when a config selects it and it is installed. */
const DRIVERS = new Set(['@haraka/postgres'])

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

  it('every workspace package is in haraka or in the suite', () => {
    const unplaced = [...pkgs.keys()].filter(
      (n) => !mta.has(n) && !SUITE.has(n) && !TEST_KITS.has(n) && !DRIVERS.has(n),
    )
    assert.deepEqual(unplaced, [])
  })

  it('neither haraka nor haraka-suite installs pg', () => {
    const installs = new Set([...mta, ...closure(pkgs, 'haraka-suite')])
    assert.deepEqual(
      [...installs].filter((n) => 'pg' in (pkgs.get(n)?.dependencies ?? {})),
      [],
    )
  })

  it('a retired name is neither a workspace package nor imported; the package it moved into is published', () => {
    const files = fs.globSync(
      ['packages/**/*.{ts,tsx}', 'plugins/**/*.{ts,tsx}', '{test,tools,bench,conformance,examples}/**/*.{ts,tsx}'],
      { cwd: ROOT, exclude: (f) => f.endsWith('node_modules') || f === 'v3' || f === 'work' },
    )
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

  it('every workspace has the root package.json version (lockstep releases)', () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    const differ = workspaceDirs(ROOT)
      .map((dir) => JSON.parse(fs.readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8')))
      .filter((pkg) => pkg.version !== version)
      .map((pkg) => `${pkg.name}@${pkg.version}`)
    assert.deepEqual(differ, [])
  })

  it('every * dependency is a workspace package, which the prepack pins to the release version', () => {
    const outside = [...pkgs.values()].flatMap((pkg) =>
      Object.entries(pkg.dependencies)
        .filter(([dep, spec]) => spec === '*' && !pkgs.has(dep))
        .map(([dep]) => `${pkg.name}: ${dep}`),
    )
    assert.deepEqual(outside, [])
  })

  it('haraka-suite depends on haraka at its own exact version (lockstep releases)', () => {
    const [haraka, suite] = ['haraka', 'haraka-suite'].map((name) =>
      JSON.parse(fs.readFileSync(path.join(pkgs.get(name)?.dir as string, 'package.json'), 'utf8')),
    )
    assert.equal(suite.version, haraka.version)
    assert.equal(suite.dependencies.haraka, haraka.version)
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

  it('reads static, re-exported, type-only and dynamic imports, not package-internal ones', () => {
    const source = [
      "import { a } from '@haraka/store'",
      'import type {',
      '  B,',
      "} from '@haraka/auth/web'",
      "export * from 'pkg/sub'",
      "import 'side-effect'",
      "const m = await import('@haraka/dav')",
      "import fs from 'node:fs'",
      "import path from 'path'",
      "import { x } from './local.ts'",
      "import { k } from '#core'",
    ].join('\n')
    assert.deepEqual(importedPackages(source).sort(), [
      '@haraka/auth',
      '@haraka/dav',
      '@haraka/store',
      'pkg',
      'side-effect',
    ])
  })
})
