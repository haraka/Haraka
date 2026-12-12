import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire, isBuiltin } from 'node:module'

import { HarakaError } from '../errors.ts'
import type { AnyPluginDefinition } from '../plugin.ts'
import type { PluginBinding } from '../scope.ts'

export type PluginSource =
  | { readonly kind: 'native'; readonly definition: AnyPluginDefinition; readonly from: string }
  /** A v3 plugin: `path` is the plain file, or the package's directory. The legacy loader takes it from here. */
  | { readonly kind: 'legacy'; readonly form: 'plain' | 'package'; readonly path: string }

export const isDefinition = (v: unknown): v is AnyPluginDefinition =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as { name?: unknown }).name === 'string' &&
  ['plugin', 'check', 'policy'].includes((v as { kind?: unknown }).kind as string)

/** v4 source has an ESM default export; a v3 plain file assigns to `exports`. */
const NATIVE_SOURCE = /^\s*export\s+default\b/m

type Manifest = {
  readonly dependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
}

const readManifest = (file: string): Manifest => JSON.parse(fs.readFileSync(file, 'utf8'))

/** The packages a manifest has npm install for it. */
const dependsOn = (manifest: Manifest): string[] => [
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.devDependencies ?? {}),
  ...Object.keys(manifest.optionalDependencies ?? {}),
]

/** The package `pkg`'s package.json as the package at `dir` resolves it; undefined when it does not. */
const packageJsonFrom = (dir: string, pkg: string): string | undefined => {
  try {
    return createRequire(path.join(dir, 'package.json')).resolve(`${pkg}/package.json`)
  } catch {
    return undefined
  }
}

/**
 * The npm plugins the package at `dir` depends on, and those each of them depends on (haraka-plugin-spf through
 * haraka-plugin-bounce): the plugins npm brings into an install with it.
 */
function pluginsOf(dir: string): ReadonlySet<string> {
  const names = new Set<string>()
  const pending = [dir]
  for (const at of pending) {
    const req = createRequire(path.join(at, 'package.json'))
    for (const name of dependsOn(readManifest(path.join(at, 'package.json')))) {
      if (!name.startsWith('haraka-plugin-') || names.has(name)) continue
      names.add(name)
      try {
        pending.push(path.dirname(req.resolve(`${name}/package.json`)))
      } catch {
        // not installed
      }
    }
  }
  return names
}

/**
 * Whether `pkg` is a copy of one of haraka's own plugins that npm hoisted into the install at `root`: the same file
 * resolves from the root and from haraka's directory, haraka's package.json depends on it (directly or through one of
 * its plugins) and the install's own package.json does not. The install did not choose such a copy
 * (`haraka-plugin-spf`, a dependency of `haraka-plugin-bounce`, beside haraka in one `node_modules`), so a built-in of
 * its name wins over it; one the install's own package.json depends on is the install's.
 */
function hoistedPlugin(pkg: string, root: string, harakaDir: string): boolean {
  const fromHaraka = packageJsonFrom(harakaDir, pkg)
  if (fromHaraka === undefined || fromHaraka !== packageJsonFrom(root, pkg)) return false
  const manifest = path.join(root, 'package.json')
  if (fs.existsSync(manifest) && dependsOn(readManifest(manifest)).includes(pkg)) return false
  return pluginsOf(harakaDir).has(pkg)
}

async function definitionOf(file: string): Promise<AnyPluginDefinition | undefined> {
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown }
  return isDefinition(mod.default) ? mod.default : undefined
}

export interface ResolveOptions {
  /** The install root: `plugins/<name>.{ts,js}` and `node_modules/` are looked up from here. */
  readonly root: string
  /** Library mode: plugins passed by value, matched by name first. */
  readonly byValue?: readonly AnyPluginDefinition[]
  /** The server's native plugins: after the install's own files and npm packages, so a v3 plugin of a name wins. */
  readonly builtins?: readonly AnyPluginDefinition[]
  /** Searched last for a v3 plain `<dir>/<name>.js`, as v3 searched its own core plugins after the install's. */
  readonly fallbackDirs?: readonly string[]
  /**
   * Searched after `fallbackDirs` for the package `haraka-plugin-<name>`, from this directory's node_modules up: the
   * plugins haraka installs as optional dependencies, as v3 found the ones it installed. The directory is haraka's own:
   * its `package.json` names its plugins, of which a built-in wins over a copy npm hoisted into the install.
   */
  readonly fallbackPackages?: string
  /** The error message for a name nothing above provides, given the default `not found` one; undefined keeps it. */
  readonly notFound?: (name: string, standard: string) => string | undefined
}

/**
 * Finds one config/plugins name (00 §5): a definition passed by value; `plugins/<name>.ts` or an ESM `.js` with a
 * default export (native); another `plugins/<name>.js` (v3 plain file); then the package `haraka-plugin-<name>` or the
 * package directory `plugins/<name>/`; then a built-in; then the package `<name>`. A package is native when its
 * default export is a definition, else a v3 package plugin.
 */
export async function resolvePlugin(binding: PluginBinding, options: ResolveOptions): Promise<PluginSource> {
  const name = binding.plugin
  const given = options.byValue?.find((d) => d.name === name)
  if (given !== undefined) return { kind: 'native', definition: given, from: 'value' }
  const dir = path.join(options.root, 'plugins')
  for (const ext of ['.ts', '.mjs', '.js']) {
    const file = path.join(dir, `${name}${ext}`)
    if (!fs.existsSync(file)) continue
    if (ext === '.js' && !NATIVE_SOURCE.test(fs.readFileSync(file, 'utf8'))) {
      return { kind: 'legacy', form: 'plain', path: file }
    }
    const definition = await definitionOf(file)
    if (definition === undefined)
      throw new HarakaError('PLUGIN_INVALID', `${file} has no plugin definition as its default export`)
    return { kind: 'native', definition, from: file }
  }
  const req = createRequire(path.join(options.root, 'package.json'))
  const fromPackage = async (pkg: string, from = req): Promise<PluginSource | undefined> => {
    // v3 config/plugins lists `tls`; Node's own modules are never plugins
    if (isBuiltin(pkg)) return undefined
    if (pkg.startsWith('./') && !fs.existsSync(path.join(dir, name, 'package.json'))) return undefined
    let main: string
    try {
      main = from.resolve(pkg)
    } catch {
      return undefined
    }
    const definition = await definitionOf(main)
    if (definition !== undefined) return { kind: 'native', definition, from: pkg }
    return { kind: 'legacy', form: 'package', path: path.dirname(from.resolve(`${pkg}/package.json`)) }
  }
  const builtin = options.builtins?.find((d) => d.name === name)
  const harakaDir = options.fallbackPackages
  const fallbackReq = harakaDir === undefined ? undefined : createRequire(path.join(harakaDir, 'package.json'))
  // v3's order (plugins.js _get_plugin_path): the npm package, a package directory in plugins/, then the bare name.
  // An installed haraka-plugin-dkim keeps signing as in v3 instead of v4's verify-only `dkim`, unless it is only a
  // hoisted copy of haraka's own.
  for (const pkg of [`haraka-plugin-${name}`, `./plugins/${name}`]) {
    if (builtin !== undefined && harakaDir !== undefined && hoistedPlugin(pkg, options.root, harakaDir)) continue
    const source = await fromPackage(pkg)
    if (source !== undefined) return source
  }
  if (builtin !== undefined) return { kind: 'native', definition: builtin, from: 'value' }
  const bare = await fromPackage(name)
  if (bare !== undefined) return bare
  for (const fallback of options.fallbackDirs ?? []) {
    const file = path.join(fallback, `${name}.js`)
    if (fs.existsSync(file)) return { kind: 'legacy', form: 'plain', path: file }
  }
  if (fallbackReq !== undefined) {
    const source = await fromPackage(`haraka-plugin-${name}`, fallbackReq)
    if (source !== undefined) return source
  }
  const standard = `plugin ${name} not found in ${dir} or node_modules`
  throw new HarakaError('PLUGIN_NOT_FOUND', options.notFound?.(name, standard) ?? standard)
}
