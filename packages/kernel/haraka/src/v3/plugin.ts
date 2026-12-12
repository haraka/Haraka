// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import vm from 'node:vm'

import * as constants from '@haraka/constants'

import { detectShape, type AddressShape } from './address.ts'
import { projectConfig } from './connection.ts'
import { logger, pluginConsole } from './logger.ts'
import * as domains from './domains.ts'
import * as outbound from './outbound.ts'
import { HookRunner, v3Priority } from './runner.ts'
import { v3Module } from './v3-modules.ts'

const constantNames: Record<string, unknown> = {}
constants.import(constantNames)
const expectedGlobals = new Set([...Object.keys(constantNames), 'server'])

/** Globals a plugin created while it loaded: sloppy-mode implicit globals that v3's sandbox kept per plugin. */
export const newGlobals = new Map<string, string[]>()

const globalKeys = () => new Set(Reflect.ownKeys(globalThis).filter((k): k is string => typeof k === 'string'))

function diffGlobals(before: Set<string>) {
  return [...globalKeys()].filter((k) => !before.has(k) && !expectedGlobals.has(k))
}

const bootGlobals = globalKeys()
const reportFile = process.env.HARAKA_LEGACY_GLOBALS_REPORT
if (reportFile) {
  process.on('exit', () => {
    const rows = [...newGlobals].map(([plugin, keys]) => ({ plugin, at: 'load', keys }))
    rows.push({ plugin: '*', at: 'exit', keys: diffGlobals(bootGlobals) })
    fs.appendFileSync(reportFile, `${JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(1), rows })}\n`)
  })
}

const exists = (p: string) => fs.existsSync(p)

const fromLegacy = createRequire(import.meta.url)

/** This package's directory: the plugins v3 installed with itself are its optional dependencies, found from here. */
export const harakaPackageDir = path.join(import.meta.dirname, '..', '..')
/** The plugins bundled with v3, shipped unmodified; searched after the install's own (README.md there). */
export const bundledPluginsDir = path.join(harakaPackageDir, 'plugins')

/**
 * A plain v3 plugin requires v3 core's own dependencies (haraka-net-utils, haraka-tld, haraka-dsn, ...) by bare name:
 * Haraka's node_modules held them. A v4 install root may not, so this package's copies stand in.
 */
function requireBare(fromPlugin: NodeJS.Require, module: string): unknown {
  try {
    return fromPlugin(module)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw err
    return v3Module(module) ?? fromLegacy(module)
  }
}
/** plugins.js is_module: import and export cannot compile as a script, which is how Node detects module syntax too. */
function isModule(source: string, filename: string): boolean {
  try {
    new vm.Script(source, { filename })
    return false
  } catch (err) {
    return err instanceof SyntaxError && /\b(import|export)\b/.test(err.message)
  }
}

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * The install root: the project under test (haraka-test-fixtures derives it from its own install path; a symlinked v4
 * kit cannot), else `HARAKA`, which `haraka -c` sets as v3's bin/haraka did, else the working directory.
 */
const projectRoot = () => process.env.HARAKA_TEST_ROOT ?? process.env.HARAKA ?? process.cwd()

/**
 * plugins.js get_timeout: `<name>.timeout`, else `plugin_timeout`, else 30 seconds. A server passes its own default
 * (smtp.ini `plugin_timeout`, which already holds the `plugin_timeout` file when smtp.ini does not set it).
 */
function v3Timeout(name: string, fallback?: number): number {
  const root = projectRoot()
  const config = projectConfig().module_config(root)
  for (const file of fallback === undefined ? [`${name}.timeout`, 'plugin_timeout'] : [`${name}.timeout`]) {
    const t = Number.parseFloat(config.get(file, { no_watch: true }))
    if (!Number.isNaN(t)) return t
  }
  return fallback ?? 30
}

export const registry = {
  registered_hooks: {} as Record<
    string,
    { plugin: string; method: string; priority: number; timeout: number; order: number }[]
  >,
  registered_plugins: {} as Record<string, Plugin>,
  plugin_list: [] as string[],
  server: { notes: {} } as Record<string, unknown>,
  runner: new HookRunner({ wouldLog: logger.would_log }),
}
logger.add_log_methods(registry, 'plugins')
let order = 0

/** Each plugin's register_hook priorities (`hook method`) and the watcher of its later register_hook calls. */
const hookState = new WeakMap<
  object,
  { readonly priorities: Map<string, number>; watch?: (hook: string, method: string) => void }
>()

function hooksOf(plugin: object) {
  let state = hookState.get(plugin)
  if (state === undefined) {
    state = { priorities: new Map() }
    hookState.set(plugin, state)
  }
  return state
}

/** The priority a plugin registered `method` for `hook` with; v3's default 0 when it gave none. */
export const hookPriority = (plugin: object, hook: string, method: string): number =>
  hookState.get(plugin)?.priorities.get(`${hook} ${method}`) ?? 0

/** Calls `watch` on each register_hook the plugin makes from now on. */
export function watchHooks(plugin: object, watch: (hook: string, method: string) => void): void {
  hooksOf(plugin).watch = watch
}

export class Plugin {
  [k: string]: any
  name: string
  base: Record<string, Plugin> = {}
  timeout: number
  hasPackageJson = false
  plugin_path: string | undefined
  config: any
  hooks: Record<string, string[]> = {}
  last_err = ''
  server: Record<string, unknown> = { notes: {} }
  address_shape: AddressShape = 'modern'

  /** `timeout`: seconds when the plugin has no `<name>.timeout` file. */
  constructor(name: string, timeout?: number) {
    this.name = name.startsWith('haraka-plugin-') ? name.slice(14) : name
    this.timeout = v3Timeout(this.name, timeout)
    this.plugin_path = this._get_plugin_path(name)
    this.config = this._get_config()
    constants.import(globalThis)
    logger.add_log_methods(this, this.name)
    this._compile()
  }

  register() {}

  haraka_require(name: string) {
    if (name === 'outbound') return outbound
    if (name === 'domains.mjs') return domains
    return createRequire(path.join(projectRoot(), 'package.json'))(`./${name}`)
  }

  core_require(name: string) {
    return this.haraka_require(name)
  }

  _get_plugin_path(name = this.name) {
    this.hasPackageJson = false
    const root = projectRoot()
    const bare = name.startsWith('haraka-plugin-') ? name.slice(14) : name
    // packages by Node's resolution from the root (its node_modules, those above it, NODE_PATH), as the core loader
    // found them: a workspace hoists them above the install
    const fromRoot = createRequire(path.join(root, 'package.json'))
    const resolveIn = (req: NodeJS.Require, id: string) => {
      try {
        return req.resolve(`${id}/package.json`)
      } catch {
        return undefined
      }
    }
    const pkg = (id: string) => resolveIn(fromRoot, id)
    const own = (id: string) => resolveIn(fromLegacy, id)
    // plugins.js _get_plugin_path in installed mode: plain file, haraka-plugin-<name>, then <name> as a folder or package
    const paths =
      process.env.HARAKA !== undefined || exists(path.join(root, 'plugins'))
        ? [
            path.resolve(root, 'plugins', `${bare}.js`),
            pkg(`haraka-plugin-${bare}`),
            path.resolve(root, '..', `haraka-plugin-${bare}`, 'package.json'),
            path.resolve(root, 'plugins', bare, 'package.json'),
            pkg(bare),
            path.join(bundledPluginsDir, `${bare}.js`),
            own(`haraka-plugin-${bare}`),
          ]
        : [
            pkg(name),
            path.resolve(root, `${name}.js`),
            path.join(bundledPluginsDir, `${bare}.js`),
            path.resolve(root, 'package.json'),
          ]
    for (const p of paths) {
      if (p === undefined || !exists(p)) continue
      if (p.endsWith(`${path.sep}package.json`) || isFile(path.join(path.dirname(p), 'package.json')))
        this.hasPackageJson = true
      return p
    }
  }

  _get_config() {
    const config = projectConfig()
    if (this.hasPackageJson)
      return config.module_config(path.dirname(this.plugin_path as string), process.env.HARAKA || projectRoot())
    if (process.env.HARAKA) return config.module_config(projectRoot(), process.env.HARAKA)
    if (process.env.HARAKA_TEST_DIR) return config.module_config(process.env.HARAKA_TEST_DIR)
    return config.module_config(projectRoot())
  }

  register_hook(hook_name: string, method_name: string, priority?: unknown) {
    const prio = v3Priority(priority)
    const state = hooksOf(this)
    state.priorities.set(`${hook_name} ${method_name}`, prio)
    registry.registered_hooks[hook_name] ??= []
    registry.registered_hooks[hook_name].push({
      plugin: this.name,
      method: method_name,
      priority: prio,
      timeout: this.timeout,
      order: order++,
    })
    this.hooks[hook_name] ??= []
    this.hooks[hook_name].push(method_name)
    registry.runner.register(hook_name, this, method_name, prio)
    this.loginfo(`registered hook ${hook_name} to ${this.name}.${method_name} priority ${prio}`)
    state.watch?.(hook_name, method_name)
  }

  inherits(parent_name: string) {
    const parent = loadAndCompile(parent_name)
    // An unresolvable core base plugin resolves to this plugin's own package.json; inheriting from it would recurse.
    if (parent.plugin_path === this.plugin_path) {
      this.logdebug(`inherits('${parent_name}') not resolvable in test fixtures; skipping`)
      return
    }
    for (const method in parent) {
      if (!this[method]) this[method] = parent[method]
    }
    if (parent.register) parent.register.call(this)
    this.base[parent_name] = parent
  }

  _make_custom_require() {
    const root = projectRoot()
    const fromRoot = createRequire(path.join(root, 'package.json'))
    const fromPlugin = createRequire(this.plugin_path as string)
    return (module: string) => {
      if (module === './config') return this.config
      // also over an install's own copy: projectConfig() explains why
      if (module === 'haraka-config') return projectConfig()
      // v3 bundled plugins reach core modules by relative path; v4 has the outbound shim in their place
      if (module === '../outbound' || module === './outbound') return outbound
      if (!module.startsWith('.')) return requireBare(fromPlugin, module)
      for (const candidate of [`${module}.js`, module]) {
        if (exists(path.join(root, candidate))) return fromRoot(module)
      }
      return fromPlugin(module)
    }
  }

  _compile() {
    const pp = this.plugin_path
    if (!pp) throw `could not find path to plugin ${this.name}`
    const before = globalKeys()
    if (this.hasPackageJson) this._load_package(pp)
    else this._load_plain(pp)
    const created = diffGlobals(before)
    if (created.length) {
      newGlobals.set(this.name, created)
      this.logwarn(`plugin created globals while loading: ${created.join(', ')}`)
    }
  }

  /** Package plugins load with real require, exports copied onto the instance, constants and server global (plugins.js:142-176). */
  _load_package(pp: string) {
    const main = createRequire(pp).resolve(path.dirname(pp))
    this._load_module(main)
    this.address_shape = detectShape(fs.readFileSync(main, 'utf8'), this.haraka?.address)
  }

  /**
   * Package and ES module plugins, as v3 since haraka/Haraka#3730: the constants and `server` are globals before the
   * module loads, so an ES module can read them at its top level. require(esm) loads an ES module synchronously.
   */
  _load_module(file: string) {
    constants.import(globalThis)
    ;(globalThis as Record<string, unknown>).server = registry.server
    const mod = createRequire(file)(file)
    for (const k in mod) this[k] = mod[k]
  }

  /**
   * Plain-file plugins: v3 ran them with vm.runInNewContext. This compiles the same source as a function in this realm,
   * with the v3 sandbox names as parameters, so Array/Error/Promise are the host's and coverage tools see the file.
   */
  _load_plain(pp: string) {
    let source: string
    try {
      source = fs.readFileSync(pp, 'utf8')
    } catch (err) {
      throw `Loading plugin ${this.name} failed: ${err}`
    }
    this.address_shape = detectShape(source)
    if (isModule(source, pp)) return this._load_module(pp)
    const scope: Record<string, unknown> = {
      require: this._make_custom_require(),
      __filename: pp,
      __dirname: path.dirname(pp),
      exports: this,
      module: { exports: this },
      console: pluginConsole(this.name),
      fetch,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      setImmediate,
      process,
      Buffer,
      Math,
      server: registry.server,
    }
    constants.import(scope)
    const names = Object.keys(scope)
    const fn = vm.compileFunction(`"use strict";\n${source}`, names, { filename: pp })
    fn.apply(
      scope,
      names.map((n) => scope[n]),
    )
  }
}

export function loadAndCompile(name: string) {
  const plugin = new Plugin(name)
  if (!plugin.plugin_path) throw `Loading plugin ${plugin.name} failed: No plugin with this name found`
  plugin._compile()
  return plugin
}
