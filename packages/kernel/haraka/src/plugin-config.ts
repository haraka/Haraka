import { fileURLToPath } from 'node:url'
import {
  ConfigError,
  type ConfigHandle,
  type ConfigIssue,
  type ConfigLoader,
  type ConfigSchema,
  type LibraryConfig,
} from '@haraka/config/schema'
import type {
  AnyPluginDefinition,
  BindingConfig,
  ConfigFileFormat,
  KernelPlugin,
  Logger,
  PluginBinding,
  PluginFileSpec,
} from '#core'

type LoadSchema = Parameters<ConfigLoader['load']>[1]
type LoadOptions = NonNullable<Parameters<ConfigLoader['load']>[2]>

/** What a plugin's hooks read as `ctx.config`: the main file's snapshot, and `files` when the plugin has extra files. */
interface Live {
  current(): unknown
  subscribe(onSwap: (config: unknown) => void): () => void
}

interface Opened {
  readonly live: Live
  readonly rules?: Readonly<Record<string, string>>
}

export interface PluginConfigOptions {
  /** Library mode: the config objects, where an extra file is keyed by its full name. */
  readonly library?: LibraryConfig
  readonly log?: Logger
}

const emptyOf = (format: ConfigFileFormat): unknown =>
  format === 'list' || format === 'data' ? [] : format === 'value' ? null : {}

function wrongShape(format: ConfigFileFormat, value: unknown): string | undefined {
  if (format === 'list' || format === 'data')
    return Array.isArray(value) && value.every((line) => typeof line === 'string')
      ? undefined
      : 'expected an array of strings'
  if (format === 'value') return value === null || typeof value === 'string' ? undefined : 'expected a string'
  return undefined
}

/**
 * Validates an extra file as the loader hands it over: a missing file is the format's empty value, and the entry's
 * schema sees the rest. The empty `shape` keeps the loader's HARAKA_* environment overrides off these files.
 */
export function fileSchema(entry: PluginFileSpec): LoadSchema & { readonly shape: object } {
  return {
    shape: {},
    '~standard': {
      version: 1,
      vendor: 'haraka',
      validate: async (input: unknown) => {
        const value = input === undefined ? emptyOf(entry.format) : input
        const message = wrongShape(entry.format, value)
        if (message !== undefined) return { issues: [{ message }] }
        return entry.schema === undefined ? { value } : entry.schema['~standard'].validate(value)
      },
    },
  } as never
}

export const defaultsDirOf = (defaults: string | URL | undefined): string | undefined =>
  defaults instanceof URL ? fileURLToPath(defaults) : defaults

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const v of Object.values(value)) deepFreeze(v)
  return Object.freeze(value)
}

/** The error a failed load raises, with the plugin and file in the text. */
function named(plugin: string, err: unknown): unknown {
  if (!(err instanceof ConfigError)) return err
  const detail = err.issues.map((i: ConfigIssue) => [i.file, i.path.join('.'), i.message].filter(Boolean).join(': '))
  return new ConfigError(err.code, `plugin ${plugin}: ${detail.join('; ')}`, err.issues)
}

/** Each loaded file's current value and its swap count; a library-mode extra never changes and has no `subscribe`. */
interface Source {
  current(): { readonly version: number; readonly value: unknown }
  subscribe?(onSwap: () => void): unknown
}

/** `schema`, telling `onBuild` each time the loader validates a read of the file, whether or not it then swaps. */
const observed = (schema: LoadSchema, onBuild: () => void): LoadSchema =>
  new Proxy(schema, {
    get: (target, key) =>
      key === '~standard'
        ? {
            ...target['~standard'],
            validate: async (value: unknown) => {
              try {
                return await target['~standard'].validate(value)
              } finally {
                onBuild()
              }
            },
          }
        : Reflect.get(target, key),
  })

/**
 * The plugins' config of one loader. A plugin with extra files has one snapshot of all its files: a swap of any file
 * publishes a new one, and while any file is invalid on disk the last good snapshot of every file stays.
 */
class PluginConfigs {
  readonly #loader: ConfigLoader
  readonly #options: PluginConfigOptions
  readonly #opened = new Map<object, Promise<Opened>>()
  readonly #idle = new Set<() => Promise<void>>()

  constructor(loader: ConfigLoader, options: PluginConfigOptions) {
    this.#loader = loader
    this.#options = options
  }

  open(def: AnyPluginDefinition): Promise<Opened> {
    const spec = def.config as NonNullable<AnyPluginDefinition['config']>
    let opened = this.#opened.get(spec)
    if (opened === undefined) {
      opened = this.#open(def.name, spec)
      this.#opened.set(spec, opened)
    }
    return opened
  }

  /** Resolves when every snapshot a swap has queued is published, and its subscribers have run. */
  async settled(): Promise<void> {
    await Promise.all([...this.#idle].map((idle) => idle()))
  }

  async #open(plugin: string, spec: NonNullable<AnyPluginDefinition['config']>): Promise<Opened> {
    const defaultsDir = defaultsDirOf(spec.defaults)
    const files = spec.files
    const watch = { onBuild: () => {} }
    const load = async (file: string, schema: LoadSchema, opts: LoadOptions = {}) => {
      try {
        const options = defaultsDir === undefined ? opts : { ...opts, defaultsDir }
        return await this.#loader.load(
          file,
          files === undefined ? schema : observed(schema, () => watch.onBuild()),
          options,
        )
      } catch (err) {
        throw named(plugin, err)
      }
    }
    const main = await load(spec.file, spec.schema as ConfigSchema<unknown>)
    const raw = spec.file.endsWith('.ini')
      ? ((await this.#loader.raw(spec.file, 'ini')) as Record<string, unknown> | undefined)
      : undefined
    const policy = raw?.policy as Readonly<Record<string, string>> | undefined
    const rules = policy === undefined ? {} : { rules: policy }
    if (files === undefined) {
      return {
        ...rules,
        live: {
          current: () => main.current().value,
          subscribe: (onSwap) => main.subscribe((next) => onSwap(next.value)),
        },
      }
    }
    const extras = new Map<string, Source>()
    for (const [name, entry] of Object.entries(files)) extras.set(name, await this.#extra(plugin, entry, load))
    const sources = [main, ...extras.values()]
    const compose = () =>
      Object.freeze({
        ...(main.current().value as object),
        files: Object.freeze(Object.fromEntries([...extras].map(([name, h]) => [name, h.current().value]))),
      })
    const names = [spec.file, ...Object.values(files).map((f) => f.file)]
    return { ...rules, live: this.#atomic(plugin, names, sources, compose, watch) }
  }

  async #extra(
    plugin: string,
    entry: PluginFileSpec,
    load: (file: string, schema: LoadSchema, opts?: LoadOptions) => Promise<ConfigHandle<unknown>>,
  ): Promise<Source> {
    const schema = fileSchema(entry)
    const library = this.#options.library
    if (library === undefined)
      return load(entry.file, schema, { format: entry.format as never, optional: entry.required !== true })
    const given = library[entry.file]
    if (given === undefined && entry.required === true)
      throw new ConfigError('CONFIG_NOT_FOUND', `plugin ${plugin}: ${entry.file}: file not found`, [])
    const result = await schema['~standard'].validate(given === undefined ? given : structuredClone(given))
    if (result.issues !== undefined) {
      const issues = result.issues.map((i) => ({
        file: entry.file,
        path: (i.path ?? []).map((p) => String(typeof p === 'object' ? p.key : p)),
        message: i.message,
      }))
      throw named(plugin, new ConfigError('CONFIG_INVALID', '', issues))
    }
    const value = deepFreeze(result.value)
    return { current: () => ({ version: 1, value }) }
  }

  #atomic(
    plugin: string,
    names: readonly string[],
    sources: readonly Source[],
    compose: () => unknown,
    watch: { onBuild: () => void },
  ): Live {
    const version = () => sources.map((s) => s.current().version).join()
    const subscribers = new Set<(config: unknown) => void>()
    const log = this.#options.log?.child({ scope: 'boot', origin: plugin })
    let published = compose()
    let publishedVersion = version()
    let queue: Promise<void> = Promise.resolve()
    let running = false
    let blocked = false

    const publish = async () => {
      running = true
      try {
        for (const file of names) {
          const results = await this.#loader.reload(file)
          if (results.some((r) => r.status === 'kept-old')) {
            blocked = true
            log?.warn(`${file} is invalid: every config file of ${plugin} keeps its last good version`)
            return
          }
        }
        blocked = false
        if (version() === publishedVersion) return
        published = compose()
        publishedVersion = version()
        for (const fn of subscribers) fn(published)
      } finally {
        running = false
      }
    }
    const schedule = () => {
      queue = queue
        .then(publish)
        .catch((err: Error) => log?.error(`config of ${plugin} not published: ${err.message}`, err))
    }
    for (const s of sources) s.subscribe?.(schedule)
    // an invalid file that becomes valid again swaps nothing when it is back to its last good text; that read still
    // lets the files that did swap meanwhile go live
    watch.onBuild = () => {
      if (blocked && !running) schedule()
    }
    this.#idle.add(async () => {
      let seen: Promise<void>
      do {
        seen = queue
        await seen
      } while (seen !== queue)
    })
    return {
      current: () => published,
      subscribe(onSwap) {
        subscribers.add(onSwap)
        return () => void subscribers.delete(onSwap)
      },
    }
  }
}

const registries = new WeakMap<ConfigLoader, PluginConfigs>()

/** One registry per loader, made by the first caller: library mode objects and the logger come from it. */
function registryOf(loader: ConfigLoader, options: PluginConfigOptions = {}): PluginConfigs {
  let registry = registries.get(loader)
  if (registry === undefined) {
    registry = new PluginConfigs(loader, options)
    registries.set(loader, registry)
  }
  return registry
}

/**
 * The loader's `config` callback for `loadPlugins`: the definition's config files through their schemas, plus the
 * operator's `[policy]` section of the main ini. A plugin without config gets `{}`.
 */
export function pluginConfig(loader: ConfigLoader, options?: PluginConfigOptions) {
  const registry = registryOf(loader, options)
  return async (definition: AnyPluginDefinition, _binding: PluginBinding): Promise<BindingConfig> => {
    if (definition.config === undefined) return { config: {} }
    const { live, rules } = await registry.open(definition)
    return { config: live.current(), ...(rules === undefined ? {} : { rules }) }
  }
}

/** Keeps a kernel binding on its config's latest snapshot: a swap reaches the next handler call (00 §3.2.5). */
export async function followConfig(loader: ConfigLoader, plugin: KernelPlugin): Promise<() => void> {
  if (plugin.definition.config === undefined) return () => undefined
  const { live } = await registryOf(loader).open(plugin.definition)
  plugin.config = live.current()
  return live.subscribe((next) => {
    plugin.config = next
  })
}

/** Calls `onSwap` with each new snapshot of a plugin's config. */
export async function onConfigSwap(
  loader: ConfigLoader,
  def: AnyPluginDefinition,
  onSwap: (config: unknown) => void,
): Promise<() => void> {
  return (await registryOf(loader).open(def)).live.subscribe(onSwap)
}

/** After a reload: resolves when every plugin's snapshot of the new files is published. */
export const configSettled = (loader: ConfigLoader): Promise<void> => registryOf(loader).settled()
