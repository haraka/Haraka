import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Action } from 'haraka/core'
import { suite } from 'haraka-suite'
import { builtinPlugins } from '../packages/kernel/haraka/src/create-server.ts'
import { createHookTable } from '../packages/kernel/haraka/src/hook-table.ts'
import { v3FirstArg, v3Hooks } from '../packages/kernel/haraka/src/legacy/hooks.ts'
import { COMMANDS, helpText } from '../tools/docs-gen/cli.ts'
import { CONFIG_FILES } from '../packages/kernel/haraka/src/config-files.ts'
import { bound, configReads, fieldInfo, packageOf, rowsOf, sourceFiles, sourceOf } from '../tools/docs-gen/config.ts'
import { hookDoc, hookMaps, interfaceOf, splitTop, typeArgs, v3Codes } from '../tools/docs-gen/hooks.ts'
import { localesPage, namespaceRows } from '../tools/docs-gen/locales.ts'
import { main, OUT, PAGES } from '../tools/docs-gen/index.ts'
import { cell, code, jsdoc, slug } from '../tools/docs-gen/markdown.ts'
import {
  contexts,
  declaration,
  firstSentence,
  linkProse,
  linker,
  objectsPage,
  splitDoc,
  typeCell,
} from '../tools/docs-gen/objects.ts'
import { closure, directory, readmeLine, readmeSection } from '../tools/docs-gen/plugins.ts'
import { literalComments } from '../tools/docs-gen/shape-source.ts'
import { tmpDir } from './support/tmp.ts'

const root = path.resolve(import.meta.dirname, '..')

for (const [file, render] of Object.entries(PAGES)) {
  test(`docs/reference/generated/${file} is up to date (npm run docs:gen)`, async () => {
    assert.equal(fs.readFileSync(path.join(OUT, file), 'utf8'), await render())
  })
}

test('main writes every page', async () => {
  const dir = path.join(tmpDir('docs-gen'), 'out')
  assert.equal(await main(dir), 0)
  assert.deepEqual(fs.readdirSync(dir).sort(), Object.keys(PAGES).sort())
})

test('the config reference lists every config file the source reads, and only those', () => {
  const read = new Set([...configReads(sourceFiles()).values()].flatMap((names) => [...names]))
  const listed = new Set(CONFIG_FILES.map((f) => f.file))
  assert.deepEqual(
    [...read].filter((f) => !listed.has(f) && !f.includes('${')),
    [],
  )
  // an entry with only `v3` is a v3 plugin's file v4 does not read
  for (const entry of CONFIG_FILES.filter(
    (e) => !e.file.startsWith('<') && !read.has(e.file) && (e.shapes || e.other),
  )) {
    const sources = [...(entry.shapes ?? []).map(sourceOf), ...(entry.other ?? []).map((s) => s.source)]
    assert.ok(
      sources.some((s) => fs.readFileSync(path.join(root, s), 'utf8').includes(`'${entry.file}'`)),
      `${entry.file} is not read, nor named in ${sources.join(', ')}`,
    )
  }
})

test("every built-in plugin's config file is in the config reference", async () => {
  const listed = new Set(CONFIG_FILES.map((f) => f.file))
  const files = (await builtinPlugins(null, undefined, [suite])).flatMap((d) => (d.config ? [d.config.file] : []))
  assert.deepEqual(
    files.filter((f) => !listed.has(f)),
    [],
  )
})

test('a key no listed shape literal defines, or a shape the source does not export, is an error', async () => {
  const store = 'haraka-suite/config'
  await assert.rejects(rowsOf({ file: 'store.ini', shapes: [{ module: store, name: 'storeShape' }] }), /\[?sharing/)
  await assert.rejects(rowsOf({ file: 'x.ini', shapes: [{ module: store, name: 'nope' }] }), /exports no nope/)
  assert.throws(() => sourceOf({ module: store, name: 'nope' }), /assigns no nope/)
})

test('reads the comments of a shape literal by key path', () => {
  const text = `const x = 1
/** not this */
export const shape = schema({
  /** The main section. */
  main: {
    /**
     * Two lines,
     * one sentence (00 §3.2.6).
     */
    a: 'int=1',
    'b-c': \`string=\${x}\`,
    "d": { type: 'int', default: 2, min: 0 }, // trailing
    list: ['x, y', { z: 1 }],
    ...other,
    e: (v) => v,
    f: { short },
  },
})`
  const comments = literalComments(text, 'shape')
  assert.equal(comments.get('main'), 'The main section.')
  assert.equal(comments.get('main.a'), 'Two lines, one sentence.')
  assert.equal(comments.get('main.b-c'), '')
  assert.equal(comments.get('main.d.min'), '')
  assert.equal(comments.get('main.e'), '')
  assert.equal(comments.has('main.z'), false)
  assert.throws(() => literalComments(text, 'missing'), /no object literal assigned to missing/)
  assert.throws(() => literalComments('const shape = { a: {', 'shape'), /unterminated/)
  assert.throws(() => literalComments('const shape = { /** a', 'shape'), /unterminated comment/)
  assert.throws(() => literalComments('const shape = { // a', 'shape'), /unterminated object literal/)
})

test('parses the field forms of the config DSL', () => {
  assert.deepEqual(fieldInfo('int=5'), { type: 'int', optional: false, default: '5' })
  assert.deepEqual(fieldInfo('secret?'), { type: 'secret', optional: true })
  assert.deepEqual(fieldInfo('enum:a|b=a'), { type: 'enum:a|b', optional: false, default: 'a' })
  assert.deepEqual(fieldInfo({ type: 'int', default: 3, min: 1, env: 'X', restart: true }), {
    type: 'int',
    optional: false,
    default: '3',
    min: 1,
    env: 'X',
    restart: true,
  })
  assert.deepEqual(fieldInfo({ type: 'bool', optional: true }), { type: 'bool', optional: true })
})

test('writes bounds in the unit of the config file', () => {
  assert.deepEqual(
    [
      bound('duration', 1_800_000),
      bound('duration', 1500),
      bound('duration', 0),
      bound('bytes', 8192),
      bound('bytes', 4096 + 1),
    ],
    ['30m', '1500ms', '0', '8KB', '4097'],
  )
  assert.equal(bound('int', 100), '100')
})

test('names the package of a source file', () => {
  assert.equal(packageOf('packages/kernel/haraka/src/config.ts'), 'haraka')
  assert.throws(() => packageOf('/nowhere/x.ts'), /is in no package/)
})

test('the hook maps and the hook table name the same hooks, and v3 hooks are among them', () => {
  const table = createHookTable(() => undefined as never, suite.hooks)
  const mapped = hookMaps('SuiteHooks').flatMap((m) => m.hooks.map((h) => h.name))
  assert.deepEqual([...mapped].sort(), Object.keys(table).sort())
  assert.deepEqual(
    Object.keys(v3Hooks(new WeakMap())).filter((h) => !mapped.includes(h)),
    [],
  )
})

test('reads interface members and the type arguments of a hook spec', () => {
  const text = `export interface Hooks<B extends X = X> {
  /** Doc. */
  a: DecideSpec<Ctx, [x: Map<string, number>], 'accept'>
  b?: TransformSpec<
    Ctx,
    (v: string) => string
  >
  c: ProvideSpec<Ctx, [], string>
}
export interface Both extends Hooks<Y>, Other {}`
  const { members } = interfaceOf(text, 'Hooks')
  assert.deepEqual(
    members.map((m) => [m.name, m.doc]),
    [
      ['a', 'Doc.'],
      ['b', ''],
      ['c', ''],
    ],
  )
  assert.deepEqual(interfaceOf(text, 'Both').extends, ['Hooks', 'Other'])
  assert.deepEqual(typeArgs(members[0]?.type as string).args, ['Ctx', '[x: Map<string, number>]', "'accept'"])
  assert.deepEqual(hookDoc(members[1] as never), {
    name: 'b',
    kind: 'transform',
    context: 'Ctx',
    args: '',
    value: '(v: string) => string',
    doc: '',
  })
  assert.equal(hookDoc(members[2] as never).value, 'string')
  assert.throws(() => interfaceOf(text, 'Missing'), /no interface Missing/)
  assert.throws(() => interfaceOf('export interface H {\n  /** doc', 'H'), /unterminated comment/)
})

test('v3 codes follow the hook: the generic mapping where it may decide, its own answer elsewhere', () => {
  const v3 = v3Hooks(new WeakMap())
  assert.deepEqual(v3Codes('queue_ok', v3.queue_ok as never, []), [])
  assert.deepEqual(v3Codes('send_email', v3.send_email as never, []), ['`DELAY` → tempfail 451'])
  assert.ok(v3Codes('get_mx', v3.get_mx as never, []).includes('`OK` → the value'))
})

test('v3 codes of an SMTP hook come from the reply table: the reply written, a refusing CONT, no other verdict', () => {
  const v3 = v3Hooks(new WeakMap())
  const all: Action[] = ['accept', 'reject', 'tempfail', 'disconnect']
  assert.deepEqual(v3Codes('queue', v3.queue as never, [...all, 'discard']), [
    '`OK` → next phase',
    '`DENY` → 550',
    '`DENYSOFT` → 450',
    '`DENYDISCONNECT` → 550 and disconnect',
    '`DENYSOFTDISCONNECT` → 421 and disconnect',
    '`CONT` → 451',
  ])
  assert.ok(v3Codes('connect', v3.connect as never, all).includes('`DENYSOFT` → 421 and disconnect'))
  assert.ok(v3Codes('connect', v3.connect as never, all).includes('`DENY` → 554, then 503 until QUIT'))
  assert.deepEqual(v3Codes('max_data_exceeded', v3.max_data_exceeded as never, ['reject', 'tempfail', 'disconnect']), [
    '`DENYSOFT` → 450',
    '`CONT` → 552',
  ])
  // a hook that cannot carry tempfail ignores DENYSOFT
  assert.deepEqual(v3Codes('max_data_exceeded', v3.max_data_exceeded as never, ['reject', 'disconnect']), [
    '`CONT` → 552',
  ])
})

test('a v3 hook whose params are neither the first argument nor none needs a doc', async () => {
  const { hooksPage } = await import('../tools/docs-gen/hooks.ts')
  const v3 = v3Hooks(new WeakMap())
  assert.equal(v3.helo?.params, v3FirstArg)
  assert.ok(Object.values(v3).every((s) => s.params === v3FirstArg || s.doc !== undefined || s.params.length === 0))
  assert.match(await hooksPage(), /### rcpt\n/)
})

test('a CLI command that fails its help text is an error', async () => {
  assert.ok(COMMANDS.includes('store'))
  await assert.rejects(helpText(['frobnicate']), /haraka frobnicate exited 2/)
})

test('finds the README line of a plugin: a list item or a table row', () => {
  const readme = [
    '- `spf` check (`mail`): SPF on MAIL FROM. More text.',
    '- `junk` policy: rules; then more',
    '  on a continuation line.',
    '',
    '| `queue/lmtp` | `lmtp.ini` | queues mail for LMTP |',
    '| `tls`, `xclient` | none | log where it lives now |',
  ].join('\n')
  assert.equal(readmeLine(readme, 'spf'), 'SPF on MAIL FROM')
  assert.equal(readmeLine(readme, 'junk'), 'rules')
  assert.equal(readmeLine(readme, 'queue/lmtp'), 'queues mail for LMTP')
  assert.equal(readmeLine(readme, 'xclient'), 'log where it lives now')
  assert.equal(readmeLine(readme, 'dmarc'), undefined)
})

test("reads a plugin's line in its module's README section, else in the whole README", () => {
  const readme = [
    '# haraka',
    '- `policy` the top-level line',
    '## Outbound delivery (`src/outbound`)',
    '| `policy` | the bounce category |',
    '## Out-of-process plugins (`src/external`)',
    '- `policy` plugin: the Postfix policy protocol',
  ].join('\n')
  const dir = 'packages/kernel/haraka'
  const file = (module: string) => path.join(import.meta.dirname, '..', dir, 'src', module, 'index.ts')
  const external = readmeSection(readme, dir, [file('external')])
  assert.equal(external.anchor, 'out-of-process-plugins-srcexternal')
  assert.equal(readmeLine(external.text, 'policy'), 'the Postfix policy protocol')
  assert.equal(readmeLine(readmeSection(readme, dir, [file('outbound')]).text, 'policy'), 'the bounce category')
  assert.deepEqual(readmeSection(readme, dir, [file('cli.ts')]), { text: readme })
  assert.deepEqual(readmeSection(readme, dir, [file('external'), file('outbound')]), { text: readme })
})

test('the plugin directory: every built-in plugin with its package, and the scope of each package', async () => {
  const { plugins, packages } = await directory()
  const byName = new Map(plugins.map((p) => [p.name, p]))
  assert.equal(byName.get('spf')?.package, 'haraka')
  assert.equal(byName.get('tls')?.package, 'haraka')
  assert.equal(byName.get('imip')?.scope, 'suite')
  const scopes = new Map(packages.map((p) => [p.name, p.scope]))
  assert.equal(scopes.get('@haraka/smtp'), 'mta')
  assert.equal(scopes.get('haraka-suite'), 'suite')
  assert.deepEqual(closure('nope', new Map()), new Set())
  assert.equal(await directory(), await directory(), 'plugins.json and plugins.md share one scan of the sources')
})

test('markdown helpers', () => {
  assert.equal(cell('a | b\n  c'), 'a \\| b c')
  assert.equal(code('a`b'), '`` a`b ``')
  assert.equal(slug('`smtp.ini`'), 'smtpini')
  assert.equal(jsdoc('*\n * One (decisions-needed #2).\n '), 'One.')
  assert.equal(jsdoc('06 M16: A (RFC 1, 06 M16) (06 M16: b).'), 'A (RFC 1) (b).')
})

test('the locales page: languages, the negotiation order from the source, and a row per namespace', () => {
  const localeSource = `/** The locales with a catalog. */
export type Locale = 'en'
/** English with accents. */
export const PSEUDO_LOCALE = 'en-XA'
export interface Negotiation {
  /** \`?lang=\` on the URL. */
  readonly explicit?: string | null
  /** The signed-in person's setting. */
  readonly account?: string | null
}
/** The language of a page, first match wins: a, b. A source without a catalog has no opinion. */
export function negotiate() {}
/** The language of text for a person: a, b. */
export const languageForPerson = 1`
  const rows = [
    { name: 'a-one', file: 'packages/kernel/suite/ui/a.i18n.ts', keys: 1000, status: 'community' as const },
    { name: 'plugin.b', file: 'plugins/b/b.i18n.ts', keys: 1, status: 'agent' as const },
  ]
  const page = localesPage({ rows, localeSource })
  assert.match(page, /\| `fr-CA` \| Canadian French \| `<name>\.<tag>\.ts`, loaded on demand \| 1 of 2 namespaces \|/)
  assert.match(page, /\| 1 \| `explicit` \| `\?lang=` on the URL\. \|\n\| 2 \| `account` \|[^\n]*\n\| 3 \| `en` \|/)
  assert.match(page, /A source without a catalog has no opinion\./)
  assert.doesNotMatch(page, /first match wins/)
  assert.match(page, /2 namespaces and 1,001 keys in English/)
  assert.match(
    page,
    /\| `a-one` \| 1000 \| community \| \[suite\/ui\/a\.i18n\.ts\]\(\.\.\/\.\.\/\.\.\/packages\/kernel\/suite\/ui\/a\.i18n\.ts\) \|/,
  )
  assert.match(page, /\| `plugin\.b` \| 1 \| agent \| \[plugins\/b\/b\.i18n\.ts\]/)
  assert.throws(
    () => localesPage({ rows, localeSource: localeSource.replace('/** The locales with a catalog. */\n', '') }),
    /no comment above export type Locale/,
  )
})

test('the namespace rows list every catalog module once, with its keys and review status', async () => {
  const rows = await namespaceRows(root, { 'webmail-core': 'community', 'admin-me': 'machine' })
  const core = rows.find((r) => r.name === 'webmail-core')
  assert.equal(core?.status, 'community')
  assert.equal(core?.file, 'packages/kernel/suite/ui/webmail/core.i18n.ts')
  assert.ok((core?.keys ?? 0) > 0)
  assert.equal(rows.find((r) => r.name === 'admin-me')?.status, 'agent')
  assert.equal(new Set(rows.map((r) => r.name)).size, rows.length)
  assert.equal(
    rows.length,
    fs.globSync(['packages/*/*/{src,ui}/**/*.i18n.ts'], { cwd: root }).length,
    'a module per namespace',
  )
})

test('a module that names a namespace nothing registered is an error', async () => {
  const dir = tmpDir('docs-gen-locales')
  const file = path.join(dir, 'packages/g/p/src/x.i18n.ts')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'export const x = "defineNamespace(\'ghost\', {})"\n')
  await assert.rejects(namespaceRows(dir, {}), /x\.i18n\.ts names ghost, which is not registered/)
})

test('reads methods, overloads, optional members, index signatures and object types over several lines', () => {
  const text = `export interface Box extends Base<X>, Omit<Other<C>, 'a' | 'b'> {
  [name: string]: unknown
  /** One. */
  get<T extends Json>(key: Key<T>): T | undefined
  get(path: string | readonly string[]): unknown
  readonly peer?: {
    readonly subject: string
    readonly emailAddress?: string
  } | null
  close(
    signal?: Signal,
  ): Promise<void>
}`
  const { members, heritage, extends: parents } = interfaceOf(text, 'Box')
  assert.deepEqual(heritage, ['Base<X>', "Omit<Other<C>, 'a' | 'b'>"])
  assert.deepEqual(parents, ['Base', 'Omit'])
  assert.deepEqual(
    members.map((m) => [m.name, m.method ?? false, m.optional ?? false]),
    [
      ['[name: string]', false, false],
      ['get', true, false],
      ['get', true, false],
      ['peer', false, true],
      ['close', true, false],
    ],
  )
  assert.equal(members[1]?.type, '<T extends Json>(key: Key<T>): T | undefined')
  assert.equal(members[1]?.doc, 'One.')
  assert.equal(members[3]?.type, '{ readonly subject: string; readonly emailAddress?: string } | null')
  assert.equal(members[4]?.type, '(signal?: Signal): Promise<void>')
  assert.deepEqual(splitTop("A<B, C>, 'x, y'"), ['A<B, C>', "'x", "y'"])
})

test('reads an exported interface, type alias or arrow function with its JSDoc', () => {
  const text = `/** An alias. */
export type Mode =
  | 'a'
  | 'b'

/** Makes one (@v3 x). */
export const make = <T extends J>(
  name: string,
  init?: () => T,
): Key<T> =>
  init === undefined ? { name } : { name, init }

export interface Empty {}`
  assert.deepEqual(declaration(text, 'Mode'), { kind: 'type', doc: 'An alias.', source: "type Mode = | 'a' | 'b'" })
  assert.deepEqual(declaration(text, 'make'), {
    kind: 'function',
    doc: 'Makes one (@v3 x).',
    source: 'make<T extends J>(name: string, init?: () => T): Key<T>',
  })
  assert.equal(declaration(text, 'Empty').kind, 'interface')
  assert.throws(() => declaration(text, 'Missing'), /no exported interface, type or const Missing/)
})

test('splits @v3 tags from a JSDoc and takes its first sentence', () => {
  assert.deepEqual(splitDoc('Gets it, e.g. `x`. More. @v3 a.b @v3 c(d)'), {
    text: 'Gets it, e.g. `x`. More.',
    v3: ['a.b', 'c(d)'],
  })
  assert.equal(firstSentence('Gets it, e.g. `x`, or v3 `a.b` as `a`. More.'), 'Gets it, e.g. `x`, or v3 `a.b` as `a`.')
  assert.equal(firstSentence('No end'), 'No end')
})

test('a type cell links the names of documented and standard types, whole words only', () => {
  const link = linker(
    new Map([
      ['Session', 'Session'],
      ['SessionContext', 'SessionContext'],
      ['Accept', 'accept'],
    ]),
  )
  assert.equal(typeCell('Session | null', link), '[`Session`](#session) `| null`')
  assert.equal(
    typeCell('Promise<SessionContext>', link),
    '[`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)`<`[`SessionContext`](#sessioncontext)`>`',
  )
  assert.equal(typeCell('readonly Sessions[]', link), '`readonly Sessions[]`')
  assert.equal(typeCell('Accept', link), '[`Accept`](#accept)')
  assert.equal(typeCell('Unknown<X>', link), '`Unknown<X>`')
})

test('prose links a type before and after its section, in code and out, and skips a standard type that opens a sentence', () => {
  const link = linker(
    new Map([
      ['Session', 'Session'],
      ['reject', 'reject'],
    ]),
  )
  const url = 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/'
  assert.equal(
    linkProse('The Session holds `Session.proxy`; call `reject()` or `accept`, not `{ reject: 1 }`.', link),
    'The [Session](#session) holds [`Session`](#session)`.proxy`; call [`reject()`](#reject) or `accept`, not `{ reject: 1 }`.',
  )
  assert.equal(
    linkProse('Set when a Set is empty. SessionContext stays.', link),
    `Set when a [Set](${url}Set) is empty. SessionContext stays.`,
  )
})

test('the objects page documents every context the hook maps name, and every link in it lands on a heading', async () => {
  const page = await objectsPage()
  for (const { name } of contexts())
    assert.match(page, new RegExp(`^### ${name} \\{#${name.toLowerCase()}\\}$`, 'm'), name)
  const ids = new Set([...page.matchAll(/^### \S+ \{#([^}]+)\}$/gm)].map((m) => m[1] as string))
  const links = [...page.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1] as string)
  assert.ok(links.length > 100)
  assert.deepEqual(
    links.filter((l) => !ids.has(l)),
    [],
  )
  assert.equal(page, await objectsPage(), 'deterministic')
})

test('the objects page gives the v3 spelling beside the member that replaces it, and says where behaviour differs', async () => {
  const page = await objectsPage()
  const row = (name: string) => page.split('\n').find((l) => l.startsWith(`| \`${name}\``)) as string
  assert.match(row('get()'), /`transaction\.header\.get_all`.*joined them into one string/)
  assert.match(row('isPrivate'), /`connection\.remote\.is_private`/)
  assert.match(row('ctx.results'), /`connection\.results`.*per message/)
})
