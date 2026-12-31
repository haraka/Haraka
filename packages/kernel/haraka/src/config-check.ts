import fs from 'node:fs'
import path from 'node:path'
import { type ConfigError, type ConfigLoader, parseIni, schema, type Shape } from '@haraka/config/schema'
import type { AnyPluginDefinition } from '#core'
import { parse as parseYaml } from 'yaml'
import { CONFIG_FILES, type KeyPattern, type V3Setting } from './config-files.ts'
import { httpEnabled, httpSchema, readListeners, serviceListenerSchema } from './config.ts'
import type { PackageExtension } from './extension.ts'
import { importInstalled } from './installed.ts'
import { defaultsDirOf, fileSchema } from './plugin-config.ts'

type LoadSchema = Parameters<ConfigLoader['load']>[1]

type LoadOptions = NonNullable<Parameters<ConfigLoader['load']>[2]>

/**
 * A file's schema, or a shape mounted under each section `at` matches. `plugin` names the owner of a plugin's extra
 * file in its problems; `load` is how the plugin reads it.
 */
type FileSchema =
  | { readonly schema: LoadSchema; readonly plugin?: string; readonly load?: LoadOptions }
  | { readonly at: string; readonly shape: Shape }

/**
 * A config file the configured services and plugins read: its schemas, every key they define (null: unknown), and
 * the v3 keys v4 does not use.
 */
export interface ReadFile {
  readonly keys: readonly KeyPattern[] | null
  readonly schemas: readonly FileSchema[]
  readonly v3: readonly V3Setting[]
  /** A native plugin's own file: a key its schema does not define is a warning, as v3 ignored it. */
  readonly plugin?: string
  /** A schema validates the values, but only ini keys are checked against it. */
  readonly typed?: true
}

export interface Readers {
  /** `config/services` names. */
  readonly services: readonly string[]
  /** The native plugin definitions config/plugins loads. */
  readonly plugins: readonly AnyPluginDefinition[]
}

const SERVICE_INI = '<service>.ini'

const isField = (v: unknown): boolean => typeof v === 'string' || typeof (v as { type?: unknown }).type === 'string'

const isCollection = (v: unknown): boolean => {
  const type = typeof v === 'string' ? v : (v as { type: string }).type
  return type === 'keys' || type.startsWith('map<')
}

/**
 * `[section, key]` of every field; ini sections are flat, so a nested shape's path joins into the section name. A
 * `map<T>` or `keys` section takes any key, and a `'*'` entry stands for any section (`<section>`).
 */
function keysOf(shape: Shape, at: string | undefined, prefix: readonly string[] = []): KeyPattern[] {
  const section = (path: readonly string[]) => [...(at === undefined ? [] : [at]), ...path].join('.')
  return Object.entries(shape).flatMap(([key, v]) => {
    const name = key === '*' ? '<section>' : key
    if (!isField(v)) return keysOf(v as Shape, at, [...prefix, name])
    if (isCollection(v)) return [[section([...prefix, name]), '<key>'] as const]
    return [[section(prefix), key] as const]
  })
}

const shapeOf = (value: object): Shape => ((value as { shape?: Shape }).shape ?? value) as Shape

/** `name` matches `pattern`, where `<…>` in the pattern stands for any non-empty name. */
export function matches(pattern: string, name: string): boolean {
  const open = pattern.indexOf('<')
  if (open < 0) return pattern === name
  const tail = pattern.slice(pattern.indexOf('>', open) + 1)
  const head = pattern.slice(0, open)
  return name.length > head.length + tail.length && name.startsWith(head) && name.endsWith(tail)
}

/**
 * The files the configured services and plugins read, from CONFIG_FILES (the config reference's list): each with
 * the schemas the server loads it with. A native plugin's file outside that list has its definition's schema.
 */
export async function readFiles(readers: Readers, root: string | null): Promise<Map<string, ReadFile>> {
  const services = new Set(readers.services)
  const plugins = new Map(readers.plugins.flatMap((d) => (d.config ? [[d.config.file, d]] : [])))
  const listeners = CONFIG_FILES.find((e) => e.file === SERVICE_INI)?.shapes ?? []
  const out = new Map<string, ReadFile>()
  for (const entry of CONFIG_FILES) {
    if (entry.file === SERVICE_INI) continue
    if (!entry.shapes && !entry.other && entry.v3) {
      out.set(entry.file, { keys: [], schemas: [], v3: entry.v3 })
      continue
    }
    const read = entry.always || entry.services?.some((s) => services.has(s)) || plugins.has(entry.file)
    if (!read || !entry.shapes) continue
    const keys: KeyPattern[] = entry.other?.flatMap((o) => o.keys ?? []) ?? []
    // the operator's verdict rules over a plugin's findings (plugin-config.ts)
    if (plugins.has(entry.file)) keys.push(['policy', '<rule>'])
    const schemas: FileSchema[] = []
    for (const ref of [...entry.shapes, ...(entry.services ? listeners : [])]) {
      const mod = (await importInstalled(ref.module, root)) as Record<string, object>
      const value = mod[ref.name] as object
      const shape = shapeOf(value)
      keys.push(...keysOf(shape, ref.at))
      const loaded = ref.schema === undefined ? value : (mod[ref.schema] as object)
      schemas.push(
        ref.at === undefined
          ? { schema: (loaded === shape ? schema(shape) : loaded) as LoadSchema }
          : { at: ref.at, shape },
      )
    }
    out.set(entry.file, { keys, schemas, v3: entry.v3 ?? [] })
  }
  for (const [file, def] of plugins) {
    if (out.has(file)) continue
    const config = def.config as NonNullable<AnyPluginDefinition['config']>
    out.set(file, {
      keys: iniKeys(file, config.schema),
      schemas: [{ schema: config.schema as LoadSchema, load: loadOptions(config.defaults) }],
      v3: [],
      plugin: def.name,
    })
  }
  for (const def of readers.plugins) {
    const config = def.config
    for (const entry of Object.values(config?.files ?? {})) {
      if (out.has(entry.file)) continue
      const schemas = [
        {
          schema: fileSchema(entry),
          plugin: def.name,
          load: { ...loadOptions(config?.defaults), format: entry.format as never, optional: entry.required !== true },
        },
      ]
      out.set(entry.file, {
        keys: entry.format === 'ini' && entry.schema !== undefined ? iniKeys(entry.file, entry.schema) : null,
        schemas,
        v3: [],
        plugin: def.name,
        ...(entry.schema !== undefined && { typed: true as const }),
      })
    }
  }
  return out
}

function loadOptions(defaults: string | URL | undefined): LoadOptions {
  const defaultsDir = defaultsDirOf(defaults)
  return defaultsDir === undefined ? {} : { defaultsDir }
}

/** The keys an ini file's schema defines, and the operator's `[policy]` rules; null for any other format. */
function iniKeys(file: string, schema: object): KeyPattern[] | null {
  const shape = (schema as { shape?: Shape }).shape
  return shape === undefined || !file.endsWith('.ini') ? null : [...keysOf(shape, undefined), ['policy', '<rule>']]
}

/** A key (or, without `key`, a section) no schema of its file defines; `v3`: a v3 key v4 does not use, and why. */
export interface UnknownKey {
  readonly file: string
  readonly section: string
  readonly key?: string
  readonly line?: number
  readonly suggestion?: string
  readonly v3?: string
}

/**
 * The 1-based line of `[section]`, or of `key` in it; keys before the first section are `main`'s. The last one: a
 * later line wins over an earlier one.
 */
export function lineOf(text: string, section: string, key?: string): number | undefined {
  let current = 'main'
  let found: number | undefined
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim()
    if (line.startsWith('[') && line.endsWith(']')) {
      current = line.slice(1, -1).trim()
      if (key === undefined && current === section) found = i + 1
    } else if (key !== undefined && current === section && line.split('=')[0]?.trim().replace(/\[\]$/, '') === key) {
      found = i + 1
    }
  }
  return found
}

/** Edits between `a` and `b`; swapping two neighbours is one. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  )
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const at = (x: number, y: number) => d[x]?.[y] as number
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, at(i - 2, j - 2) + 1)
      ;(d[i] as number[])[j] = best
    }
  }
  return d[a.length]?.[b.length] as number
}

/** The closest literal name within a typo or two, for "did you mean". */
function nearest(word: string, names: Iterable<string>): string | undefined {
  let best: string | undefined
  let bestDistance = Math.min(2, Math.floor(word.length / 3))
  for (const name of new Set(names)) {
    if (name.includes('<')) continue
    const d = distance(word, name)
    if (d > 0 && d <= bestDistance) {
      best = name
      bestDistance = d - 1
    }
  }
  return best
}

/** An ini file's sections, or a YAML file's read the same way: its top-level values are `main`'s. */
function sectionsOf(file: string, text: string): Record<string, Record<string, unknown>> | undefined {
  if (!/\.ya?ml$/.test(file)) {
    const parsed = parseIni(file, text)
    return parsed.issues.length ? undefined : (parsed.value as Record<string, Record<string, unknown>>)
  }
  let doc: unknown
  try {
    doc = parseYaml(text)
  } catch {
    return undefined
  }
  const out: Record<string, Record<string, unknown>> = { main: {} }
  for (const [key, value] of Object.entries(doc ?? {})) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value))
      out[key] = value as Record<string, unknown>
    else (out.main as Record<string, unknown>)[key] = value
  }
  return out
}

/** The sections and keys in the ini and YAML files of `dir` that no schema of their file defines. */
export function unknownKeys(dir: string, files: ReadonlyMap<string, ReadFile>): UnknownKey[] {
  const out: UnknownKey[] = []
  for (const [file, { keys, v3 }] of files) {
    const full = path.join(dir, file)
    if (keys === null || !fs.existsSync(full)) continue
    const text = fs.readFileSync(full, 'utf8')
    const parsed = sectionsOf(file, text)
    // an unparsable line is the value check's to report, and it fails the file's load at start
    if (!parsed) continue
    for (const [section, values] of Object.entries(parsed)) {
      // a section a shape names exactly is only its keys: `[<driver>]`-style patterns cover the other sections
      const exact = keys.filter(([s]) => s === section)
      const known = exact.length ? exact : keys.filter(([s]) => matches(s, section))
      const v3Of = (key: string) => v3.find((v) => v.keys.some(([s, k]) => matches(s, section) && matches(k, key)))?.v4
      // parseIni always has a `main`; an empty section sets nothing
      const set = Object.keys(values)
      if (!known.length && set.length && !set.some(v3Of)) {
        const suggestion = nearest(
          section,
          keys.map(([s]) => s),
        )
        out.push({ file, section, line: lineOf(text, section), ...(suggestion && { suggestion }) })
        continue
      }
      for (const key of set) {
        if (known.some(([, k]) => matches(k, key))) continue
        const line = lineOf(text, section, key)
        const why = v3Of(key)
        const suggestion =
          why === undefined
            ? nearest(
                key,
                known.map(([, k]) => k),
              )
            : undefined
        out.push({ file, section, key, line, ...(why !== undefined && { v3: why }), ...(suggestion && { suggestion }) })
      }
    }
  }
  return out
}

/** `outbound.ini line 3: [retry] max_agee: unknown key<note>; did you mean max_age?` */
export function describeUnknown(u: UnknownKey, note = ''): string {
  const where = `${u.file}${u.line === undefined ? '' : ` line ${u.line}`}`
  const what = u.key === undefined ? `[${u.section}]: unknown section` : `[${u.section}] ${u.key}: unknown key`
  const hint =
    u.suggestion === undefined ? '' : `; did you mean ${u.key === undefined ? `[${u.suggestion}]` : u.suggestion}?`
  return `${where}: ${what}${note}${hint}`
}

/** One line per file with v3 keys v4 does not use (boot). */
export function v3Summary(found: readonly UnknownKey[]): string[] {
  const byFile = Map.groupBy(
    found.filter((u) => u.v3 !== undefined),
    (u) => u.file,
  )
  return [...byFile].map(
    ([file, keys]) => `${file}: ${keys.length} v3 settings v4 does not use; haraka config check lists them`,
  )
}

/** One line per file and reason: the v3 keys, their lines, and why v4 does not use them (`config check`). */
export function v3Notes(found: readonly UnknownKey[]): string[] {
  const byReason = Map.groupBy(
    found.filter((u) => u.v3 !== undefined),
    (u) => `${u.file}: ${u.v3}`,
  )
  return [...byReason].map(([, keys]) => {
    const [{ file, v3 }] = keys as [UnknownKey, ...UnknownKey[]]
    const where = keys
      .map((u) => `[${u.section}] ${u.key}${u.line === undefined ? '' : ` (line ${u.line})`}`)
      .join(', ')
    return `${file}: ${where}: v3 setting, not used by v4: ${v3}`
  })
}

function describeIssues(err: ConfigError, file: string, text: string, plugin?: string): string[] {
  return err.issues.map((issue) => {
    const [first, ...rest] = issue.path
    const key = rest.length ? issue.path.at(-1) : undefined
    const section = rest.length ? issue.path.slice(0, -1).join('.') : first
    const line = issue.line ?? (section === undefined ? undefined : lineOf(text, section, key))
    const where = `${file}${line === undefined ? '' : ` line ${line}`}${plugin === undefined ? '' : ` (plugin ${plugin})`}`
    const what = section === undefined ? '' : key === undefined ? `[${section}]: ` : `[${section}] ${key}: `
    return `${where}: ${what}${issue.message}`
  })
}

/** Loads each file present in `dir` (or in its plugin's defaults) through each of its schemas; the problems found, once each. */
export async function invalidValues(
  dir: string,
  loader: ConfigLoader,
  files: ReadonlyMap<string, ReadFile>,
): Promise<string[]> {
  const problems = new Set<string>()
  for (const [file, { schemas }] of files) {
    const full = path.join(dir, file)
    const text = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : ''
    for (const fileSchema of schemas) {
      const load = 'load' in fileSchema ? fileSchema.load : undefined
      const shipped = load?.defaultsDir !== undefined && fs.existsSync(path.join(load.defaultsDir, file))
      if (!fs.existsSync(full) && !shipped && load?.optional !== false) continue
      const mounted =
        'at' in fileSchema
          ? Object.keys(parseIni(file, text).value as object)
              .filter((s) => matches(fileSchema.at, s))
              .map((s) => schema({ [s]: fileSchema.shape }))
          : [fileSchema.schema]
      for (const s of mounted) {
        try {
          await loader.load(file, s, load)
        } catch (err) {
          const plugin = 'plugin' in fileSchema ? fileSchema.plugin : undefined
          for (const p of describeIssues(err as ConfigError, file, text, plugin)) problems.add(p)
        }
      }
    }
  }
  return [...problems]
}

/** The file (or path) and line a finding names: `smtp.ini line 3: …`, `a.ini: [s] k (line 35): …`, `cannot read <path>: …`. */
function placeOf(text: string): readonly [string, number] {
  const file = /^cannot \w+ (\S+): /.exec(text)?.[1] ?? /^[^\s:]+/.exec(text)?.[0] ?? ''
  return [file, Number(/\bline (\d+)/.exec(text)?.[1] ?? 0)]
}

/** `config check` lines by file, then line. */
export function inPlaceOrder(lines: readonly string[]): string[] {
  return lines.toSorted((a, b) => {
    const [fileA, lineA] = placeOf(a)
    const [fileB, lineB] = placeOf(b)
    return fileA < fileB ? -1 : fileA > fileB ? 1 : lineA - lineB
  })
}

/** The 1-based line of a config/plugins entry for `plugin`, ignoring comments. */
export function pluginLine(text: string, plugin: string): number | undefined {
  const i = text.split('\n').findIndex((l) => {
    const comment = l.search(/[#;]/)
    return (comment < 0 ? l : l.slice(0, comment)).trim().split(/\s+/)[0] === plugin
  })
  return i < 0 ? undefined : i + 1
}

const CONFIG_FILE = /\.(?:ini|json|ya?ml)$/

/** The name a v3 plugin reads its config under: `haraka-plugin-dkim` and `queue/dkim` read `dkim.ini`. */
function v3ConfigName(plugin: string): string {
  const base = path.posix.basename(plugin)
  return base.startsWith('haraka-plugin-') ? base.slice('haraka-plugin-'.length) : base
}

/**
 * The config files in `dir` no schema checks: their own, because a v3 plugin (`v3Plugins`, config/plugins names)
 * reads them in place of the native one, or because no configured service or plugin reads them.
 */
export function unchecked(dir: string, read: ReadonlyMap<string, ReadFile>, v3Plugins: readonly string[]): string[] {
  const shaped = new Set(CONFIG_FILES.filter((e) => e.shapes).map((e) => e.file))
  const present = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && CONFIG_FILE.test(f.name))
    .map((f) => f.name)
    .sort()
  const v3Reader = (file: string) => v3Plugins.find((p) => v3ConfigName(p) === file.slice(0, file.lastIndexOf('.')))
  const notRead = present.filter((f) => !read.has(f) && shaped.has(f))
  const unread = notRead.filter((f) => v3Reader(f) === undefined)
  const keysUnchecked = present.filter((f) => (read.has(f) ? read.get(f)?.keys === null : !shaped.has(f)))
  const typed = keysUnchecked.filter((f) => read.get(f)?.typed)
  const noSchema = keysUnchecked.filter((f) => !read.get(f)?.typed)
  return [
    ...(noSchema.length ? [`keys not checked (no schema): ${noSchema.join(', ')}`] : []),
    ...(typed.length ? [`keys not checked (not an ini file): ${typed.join(', ')}`] : []),
    ...notRead.flatMap((f) => {
      const plugin = v3Reader(f)
      return plugin === undefined ? [] : [`keys not checked (read by v3 plugin ${plugin}): ${f}`]
    }),
    ...(unread.length ? [`not checked (no configured service or plugin reads them): ${unread.join(', ')}`] : []),
  ]
}

/** `host:port`, bracketed when the host is IPv6 or a list. */
const address = (host: string, port: number) => (/[:,]/.test(host) ? `[${host}]:${port}` : `${host}:${port}`)

/**
 * What each configured service listens on, in config/services order, then the HTTP listener: `<name> <address>`, or
 * `<name> off` for one the config turns off. A service's `[listener:<name>]` sections are read here; listeners an
 * extension's service configures otherwise come from its `listeners`.
 */
export async function listenersOn(
  loader: ConfigLoader,
  services: readonly string[],
  extensions: readonly Pick<PackageExtension, 'listeners'>[],
): Promise<string[]> {
  const out: string[] = []
  for (const service of services) {
    if (service === 'smtp') {
      for (const l of await readListeners(loader)) out.push(`${l.name} ${address(l.host, l.port)}`)
      continue
    }
    const raw = ((await loader.raw(`${service}.ini`, 'ini')) ?? {}) as Record<string, unknown>
    for (const [section, value] of Object.entries(raw)) {
      if (!section.startsWith('listener:')) continue
      const v = await serviceListenerSchema['~standard'].validate(value)
      // an invalid section is a problem of its own (invalidValues)
      if ('value' in v && v.value)
        out.push(`${section.slice('listener:'.length)} ${address(v.value.host, v.value.port)}`)
    }
    for (const e of extensions) for (const l of (await e.listeners?.(service, loader)) ?? []) out.push(l)
  }
  const http = (await loader.load('http.ini', httpSchema)).current().value.main
  if (await httpEnabled(loader, http.enabled)) out.push(`http ${address(http.host, http.port)}`)
  return out
}
