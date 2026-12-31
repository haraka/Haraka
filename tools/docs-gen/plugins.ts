import fs from 'node:fs'
import path from 'node:path'
import type { AnyPluginDefinition } from 'haraka/core'
import { suite } from 'haraka-suite'
import { builtinPlugins } from '../../packages/kernel/haraka/src/create-server.ts'
import { packageOf, sourceFiles, sourceText } from './config.ts'
import { code, GENERATED, slug, table } from './markdown.ts'

const ROOT = path.resolve(import.meta.dirname, '../..')

export type Scope = 'mta' | 'suite' | 'library'

/** One entry of plugins.json; harakamail.com adds the haraka-plugin-* packages of the npm registry to it. */
export interface PluginEntry {
  readonly name: string
  readonly package: string
  /** The package directory, repo-relative; its README.md documents the plugin. */
  readonly path: string
  /** The anchor of the README section that documents it, in a package with a section per module. */
  readonly section?: string
  readonly description: string
  readonly kind: 'native'
  readonly type: AnyPluginDefinition['kind']
  readonly scope: Exclude<Scope, 'library'>
  readonly hooks: readonly string[]
  readonly config: readonly string[]
}

export interface PackageEntry {
  readonly name: string
  readonly path: string
  readonly description: string
  readonly scope: Scope
}

interface Pkg {
  readonly name: string
  readonly description?: string
  readonly dependencies?: Readonly<Record<string, string>>
}

/** Every workspace package by npm name, with its repo-relative directory. */
export function workspace(dir = ROOT): Map<string, Pkg & { path: string }> {
  const out = new Map<string, Pkg & { path: string }>()
  for (const file of fs.globSync('packages/*/*/package.json', { cwd: dir }).sort()) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as Pkg
    out.set(pkg.name, { ...pkg, path: path.dirname(file) })
  }
  return out
}

/** The workspace packages `name` depends on, itself included. */
export function closure(name: string, pkgs: ReadonlyMap<string, Pkg>, seen = new Set<string>()): Set<string> {
  if (seen.has(name) || !pkgs.has(name)) return seen
  seen.add(name)
  for (const dep of Object.keys(pkgs.get(name)?.dependencies ?? {})) closure(dep, pkgs, seen)
  return seen
}

/**
 * The README line that names a plugin: a list item (`` - `spf` check (`mail`): text ``) or a table row
 * (`` | `toobusy` | … | text | ``); its first sentence.
 */
export function readmeLine(readme: string, plugin: string): string | undefined {
  const name = plugin.split('/').at(-1) as string
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  const id = `\`(?:${esc(plugin)}|${esc(name)})\``
  const row = new RegExp(`^\\|[^|\\n]*${id}[^\\n]*\\|\\s*([^|\\n]+?)\\s*\\|\\s*$`, 'm').exec(readme)
  const item = new RegExp(`^- ${id}[^:\\n]*:\\s*((?:.|\\n(?! *-|\\n))*)`, 'm').exec(readme)
  const text = (row ?? item)?.[1]?.replace(/\s+/g, ' ').trim()
  return text?.replace(/^(.*?[.;])\s.*$/, '$1').replace(/[.;]$/, '')
}

const hooksOf = (d: AnyPluginDefinition): string[] =>
  d.kind === 'plugin' ? Object.keys(d.hooks ?? {}) : d.kind === 'check' ? [d.phase] : [...d.phases]

/**
 * The package whose plugin source names it (`name: '<name>'`, or `notice('<name>'` for the ported v3 plugins' notices),
 * and those source files.
 */
function definedIn(name: string, files: readonly string[]): { readonly pkg: string; readonly files: string[] } {
  const literal = new RegExp(`(?:\\bname: |\\bnotice\\()'${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}'`)
  const defines = /\bdefine(?:Plugin|Check|Policy)(?:For)?\b/
  const sources = files.filter((f) => {
    const text = sourceText(f)
    return defines.test(text) && literal.test(text)
  })
  const pkgs = new Set(sources.map(packageOf))
  if (pkgs.size !== 1) throw new Error(`plugin ${name} is defined in ${pkgs.size} packages: ${[...pkgs].join(', ')}`)
  return { pkg: [...pkgs][0] as string, files: sources }
}

/**
 * The README section of the module the `files` (in package directory `dir`) are in, and its anchor: a package that
 * absorbed others has a section per module, headed `` ## <title> (`src/<module>`) ``. Else the whole README.
 */
export function readmeSection(
  readme: string,
  dir: string,
  files: readonly string[],
): { readonly text: string; readonly anchor?: string } {
  const modules = new Set(files.map((f) => path.relative(path.join(ROOT, dir, 'src'), f).split(path.sep)[0]))
  const [module] = modules
  const heading = new RegExp(`^## (.*\\(\`src/${module}\`\\))$`, 'm').exec(readme)
  if (modules.size !== 1 || !heading) return { text: readme }
  const rest = readme.slice(heading.index + heading[0].length)
  const end = /^## /m.exec(rest)
  return { text: rest.slice(0, end?.index), anchor: slug(heading[1] as string) }
}

type Directory = { plugins: PluginEntry[]; packages: PackageEntry[] }

let built: Promise<Directory> | undefined

/** The plugins and packages, built once per run: plugins.json and plugins.md show the same data. */
export function directory(): Promise<Directory> {
  built ??= buildDirectory()
  return built
}

async function buildDirectory(): Promise<Directory> {
  const pkgs = workspace()
  const mta = closure('haraka', pkgs)
  const suiteDeps = closure('haraka-suite', pkgs)
  const scope = (name: string): Scope => (mta.has(name) ? 'mta' : suiteDeps.has(name) ? 'suite' : 'library')
  const files = sourceFiles()
  const suitePlugins = new Set(Object.keys(suite.plugins ?? {}))
  const plugins = (await builtinPlugins(null, undefined, [suite])).map((d): PluginEntry => {
    const { pkg, files: sources } = definedIn(d.name, files)
    const dir = pkgs.get(pkg)?.path as string
    const section = readmeSection(fs.readFileSync(path.join(ROOT, dir, 'README.md'), 'utf8'), dir, sources)
    const description = readmeLine(section.text, d.name)
    if (description === undefined) throw new Error(`${dir}/README.md has no line for plugin ${d.name}`)
    return {
      name: d.name,
      package: pkg,
      path: dir,
      ...(section.anchor && { section: section.anchor }),
      description,
      kind: 'native',
      type: d.kind,
      scope: suitePlugins.has(d.name) ? 'suite' : 'mta',
      hooks: hooksOf(d),
      config: d.config ? [d.config.file, ...Object.values(d.config.files ?? {}).map((e) => e.file)] : [],
    }
  })
  const packages = [...pkgs.values()].map((p) => ({
    name: p.name,
    path: p.path,
    description: p.description ?? '',
    scope: scope(p.name),
  }))
  return { plugins, packages }
}

export async function pluginsJson(): Promise<string> {
  return `${JSON.stringify(await directory(), null, 2)}\n`
}

export async function pluginsPage(): Promise<string> {
  const { plugins, packages } = await directory()
  const link = (p: { path: string; section?: string }, text: string) =>
    `[${text}](../../../${p.path}/README.md${p.section ? `#${p.section}` : ''})`
  return `${[
    '# Plugin and package directory',
    GENERATED('the built-in plugin list, package.json files and READMEs'),
    'Built-in plugins run when `config/plugins` names them; an installed plugin of the same name wins. `suite` plugins and packages need haraka-suite. plugins.json has the same data.',
    '## Built-in plugins',
    table(
      ['Plugin', 'Type', 'Scope', 'Hooks', 'Config', 'Description'],
      plugins.map((p) => [
        link(p, code(p.name)),
        p.type,
        p.scope,
        p.hooks.map(code).join(', '),
        p.config.map(code).join(', '),
        p.description,
      ]),
    ),
    '## Packages',
    table(
      ['Package', 'Scope', 'Description'],
      packages.map((p) => [link(p, code(p.name)), p.scope, p.description]),
    ),
  ].join('\n\n')}\n`
}
