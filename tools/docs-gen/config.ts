import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { envName, type FieldDef, type Shape } from '@haraka/config/schema'
import { CONFIG_FILES, type ConfigFile, type ShapeRef } from '../../packages/kernel/haraka/src/config-files.ts'
import { code, GENERATED, slug, table } from './markdown.ts'
import { literalComments } from './shape-source.ts'

const ROOT = path.resolve(import.meta.dirname, '../..')
const OUT = path.join(ROOT, 'docs/reference/generated')

/** A config read in package source: `.load('x.ini', …)`, `.raw('x', …)`, a plugin's `config: { file: 'x.ini' }`. */
const READ =
  /(?:\b(?:config|loader)\.(?:load|raw)|\bconfig)\(\s*(['"])([^'"]+)\1|(?<![\w'"])file:\s*(['"])([^'"]+)\3|_INI\s*=\s*(['"])([^'"]+)\5/g

/** CONFIG_FILES names every file without reading any. */
const REGISTRY = 'packages/kernel/haraka/src/config-files.ts'

export const sourceFiles = (dir = ROOT): string[] =>
  fs
    .globSync('packages/*/*/src/**/*.ts', { cwd: dir })
    .filter((f) => f !== REGISTRY)
    .map((f) => path.join(dir, f))

const texts = new Map<string, string>()

/** A source file's text, read once per run: each page scans the same files. */
export function sourceText(file: string): string {
  let text = texts.get(file)
  if (text === undefined) {
    text = fs.readFileSync(file, 'utf8')
    texts.set(file, text)
  }
  return text
}

/** The config file names each source file reads, as `source → names`. */
export function configReads(files: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const file of files)
    for (const m of sourceText(file).matchAll(READ)) {
      const name = (m[2] ?? m[4] ?? m[6]) as string
      if (!out.has(file)) out.set(file, new Set())
      out.get(file)?.add(name)
    }
  return out
}

/** The npm name of the package a source file belongs to. */
export function packageOf(file: string): string {
  for (let dir = path.dirname(path.resolve(ROOT, file)); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const pkg = path.join(dir, 'package.json')
    if (fs.existsSync(pkg)) return (JSON.parse(sourceText(pkg)) as { name: string }).name
  }
  throw new Error(`${file} is in no package`)
}

export interface FieldInfo {
  readonly type: string
  readonly default?: string
  readonly optional: boolean
  readonly description?: string
  readonly min?: number
  readonly max?: number
  readonly env?: string
  readonly restart?: boolean
}

/** A field of the config DSL: `type`, `type=default`, `type?` or the object form. */
export function fieldInfo(field: string | FieldDef): FieldInfo {
  if (typeof field !== 'string') {
    const { type, default: def, optional = false, ...rest } = field
    return { type, optional, ...(def !== undefined && { default: String(def) }), ...rest }
  }
  const m = /^([^=?]+)(\?)?(?:=(.*))?$/s.exec(field) as RegExpExecArray
  return { type: m[1] as string, optional: m[2] === '?', ...(m[3] !== undefined && { default: m[3] }) }
}

const isField = (v: unknown): v is string | FieldDef =>
  typeof v === 'string' || (typeof v === 'object' && v !== null && typeof (v as FieldDef).type === 'string')

export function fieldsOf(shape: Shape, prefix: readonly string[] = []): { path: string[]; field: FieldInfo }[] {
  return Object.entries(shape).flatMap(([key, v]) =>
    isField(v) ? [{ path: [...prefix, key], field: fieldInfo(v) }] : fieldsOf(v as Shape, [...prefix, key]),
  )
}

async function shapeOf(ref: ShapeRef): Promise<Shape> {
  const value = (await import(ref.module))[ref.name] as (Shape & { shape?: Shape }) | undefined
  if (value === undefined) throw new Error(`${ref.module} exports no ${ref.name}`)
  return value.shape ?? value
}

const sources = new Map<string, string>()

/** The source file of the package `ref.module` that assigns the literal of `ref.name`. */
export function sourceOf(ref: ShapeRef): string {
  const key = `${ref.module}\0${ref.name}`
  let file = sources.get(key)
  if (file === undefined) {
    file = findSource(ref)
    sources.set(key, file)
  }
  return file
}

function findSource(ref: ShapeRef): string {
  let dir = path.dirname(fileURLToPath(import.meta.resolve(ref.module)))
  while (!fs.existsSync(path.join(dir, 'package.json'))) dir = path.dirname(dir)
  const assigns = new RegExp(`\\bconst ${ref.name}\\b`)
  const file = fs
    .globSync('src/**/*.ts', { cwd: dir })
    .map((f) => path.join(dir, f))
    .find((f) => assigns.test(sourceText(f)))
  if (file === undefined) throw new Error(`${ref.module} assigns no ${ref.name}`)
  return path.relative(ROOT, file)
}

export interface Row {
  readonly path: readonly string[]
  readonly field: FieldInfo
  readonly description: string
  readonly package: string
}

/** The keys of a file, each from the shape literal that defines it; a key no listed literal defines is an error. */
export async function rowsOf(entry: ConfigFile): Promise<{ rows: Row[]; sections: Map<string, string> }> {
  const rows = new Map<string, Row>()
  const sections = new Map<string, string>()
  const unclaimed = new Set<string>()
  for (const ref of entry.shapes ?? []) {
    const at = ref.at === undefined ? [] : [ref.at]
    const shape = await shapeOf(ref)
    const source = sourceOf(ref)
    const comments = literalComments(sourceText(path.join(ROOT, source)), ref.name)
    const pkg = packageOf(source)
    for (const { path: p, field } of fieldsOf(shape)) {
      const key = [...at, ...p].join('.')
      const comment = comments.get(p.join('.'))
      if (comment === undefined) {
        if (!rows.has(key)) unclaimed.add(key)
        continue
      }
      unclaimed.delete(key)
      for (let i = 1; i < p.length; i++) {
        const section = comments.get(p.slice(0, i).join('.'))
        if (section) sections.set([...at, ...p.slice(0, i)].join('.'), section)
      }
      rows.set(key, { path: [...at, ...p], field, description: field.description ?? comment, package: pkg })
    }
  }
  if (unclaimed.size) throw new Error(`${entry.file}: ${[...unclaimed].join(', ')} defined in no listed source`)
  return { rows: [...rows.values()], sections }
}

const keyName = (p: readonly string[]) =>
  code(p.length === 1 ? (p[0] as string) : `[${p.slice(0, -1).join('.')}] ${p.at(-1)}`)

const UNITS: Readonly<Record<string, readonly (readonly [number, string])[]>> = {
  duration: [
    [86_400_000, 'd'],
    [3_600_000, 'h'],
    [60_000, 'm'],
    [1000, 's'],
    [1, 'ms'],
  ],
  bytes: [
    [1024 * 1024 * 1024, 'GB'],
    [1024 * 1024, 'MB'],
    [1024, 'KB'],
  ],
}

/** A bound in the unit the config file uses: `1800000` of a duration is `30m`, `8192` bytes are `8KB`. */
export function bound(type: string, n: number): string {
  const unit = UNITS[type]?.find(([size]) => n >= size && n % size === 0)
  return unit ? `${n / unit[0]}${unit[1]}` : String(n)
}

function typeOf(f: FieldInfo): string {
  const type = f.type.startsWith('enum:') ? f.type.slice(5).split('|').map(code).join(' | ') : code(f.type)
  const bounds = [
    f.min === undefined ? '' : `≥ ${bound(f.type, f.min)}`,
    f.max === undefined ? '' : `≤ ${bound(f.type, f.max)}`,
  ].filter(Boolean)
  return bounds.length ? `${type} (${bounds.join(', ')})` : type
}

function defaultOf(f: FieldInfo): string {
  if (f.default === undefined) return f.optional ? 'unset' : 'required'
  return f.default === '' ? 'empty' : code(f.default)
}

function describe(row: Row): string {
  const f = row.field
  return [row.description, f.env ? `Env: ${code(f.env)}.` : '', f.restart ? 'Needs a restart.' : '']
    .filter(Boolean)
    .join(' ')
}

/** The packages whose source reads `file`. */
function readersOf(file: string, reads: ReadonlyMap<string, ReadonlySet<string>>, entry: ConfigFile): string[] {
  const sources = [...reads].filter(([, names]) => names.has(file)).map(([source]) => source)
  for (const s of entry.shapes ?? []) sources.push(sourceOf(s))
  for (const s of entry.other ?? []) sources.push(s.source)
  return [...new Set(sources.map(packageOf))].sort()
}

async function fileSection(entry: ConfigFile, reads: ReadonlyMap<string, ReadonlySet<string>>): Promise<string> {
  const { rows, sections } = await rowsOf(entry)
  const link = (ref: ShapeRef) => `[${code(ref.name)}](${path.relative(OUT, path.join(ROOT, sourceOf(ref)))})`
  const parts = [`### ${code(entry.file)}`, `Read by ${readersOf(entry.file, reads, entry).map(code).join(', ')}.`]
  if (entry.shapes?.length) parts.push(`Keys from ${entry.shapes.map(link).join(', ')}.`)
  for (const [section, about] of sections) parts.push(`${code(`[${section}]`)}: ${about}`)
  const several = new Set(rows.map((r) => r.package)).size > 1
  const head = ['Key', 'Type', 'Default', 'Description', ...(several ? ['Package'] : [])]
  const cells = (r: Row) => [keyName(r.path), typeOf(r.field), defaultOf(r.field), describe(r)]
  if (rows.length)
    parts.push(
      table(
        head,
        rows.map((r) => (several ? [...cells(r), code(r.package)] : cells(r))),
      ),
    )
  for (const o of entry.other ?? [])
    parts.push(
      `${rows.length ? 'Also read without a schema' : 'Read without a schema'} (${code(packageOf(o.source))}): ${o.about}`,
    )
  for (const v of entry.v3 ?? []) parts.push(`v3, not used by v4: ${v.keys.map(keyName).join(', ')}: ${v.v4}.`)
  return parts.join('\n\n')
}

export async function configPage(): Promise<string> {
  const reads = configReads(sourceFiles())
  const example = envName('smtp.ini', ['main', 'nodes'])
  const parts = [
    '# Config reference',
    GENERATED('the config shapes, their comments and packages/kernel/haraka/src/config-files.ts'),
    [
      'Every file v4 reads from the config directory (`<dir>/config` of `haraka -c <dir>`, else `<dir>`). A key with',
      `a schema can be set from the environment: smtp.ini \`[main] nodes\` is \`${example}\`. A value may be`,
      `\`\${env:NAME}\`, \`\${env:NAME:-fallback}\` or \`\${file:/path}\`. Each plugin's ini file also takes a \`[policy]\` section:`,
      "verdict rules over the plugin's findings.",
    ].join('\n'),
    '## Index',
    table(
      ['File', 'Keys'],
      CONFIG_FILES.map((e) => [`[${code(e.file)}](#${slug(e.file)})`, e.shapes?.length ? 'schema' : 'no schema']),
    ),
    '## Files',
  ]
  for (const entry of CONFIG_FILES) parts.push(await fileSection(entry, reads))
  return `${parts.join('\n\n')}\n`
}
