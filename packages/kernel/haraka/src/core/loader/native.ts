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
   * plugins haraka installs as optional dependencies, as v3 found the ones it installed.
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
  const fallbackReq =
    options.fallbackPackages === undefined
      ? undefined
      : createRequire(path.join(options.fallbackPackages, 'package.json'))
  // an install with haraka as a dependency has haraka's own plugin packages hoisted beside its own: not the install's
  const hoisted = (pkg: string) => {
    const at = (r: NodeJS.Require | undefined) => {
      try {
        return r?.resolve(`${pkg}/package.json`)
      } catch {
        return undefined
      }
    }
    return fallbackReq !== undefined && at(fallbackReq) !== undefined && at(fallbackReq) === at(req)
  }
  // v3's order (plugins.js _get_plugin_path): the npm package, a package directory in plugins/, then the bare name.
  // An installed haraka-plugin-dkim keeps signing as in v3 instead of v4's verify-only `dkim`.
  for (const pkg of [`haraka-plugin-${name}`, `./plugins/${name}`]) {
    if (builtin !== undefined && hoisted(pkg)) continue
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
