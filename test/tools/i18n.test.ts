import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  allowedProblems,
  coveredFiles,
  englishOnlyProblems,
  loadAllowed,
  main,
  type Allowed,
  type Pending,
  type EnglishOnly,
  review,
} from '../../tools/i18n/check.ts'
import { findHits, type Hit } from '../../tools/i18n/extract.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

const ROOT = path.join(import.meta.dirname, '../..')
const UI = 'packages/kernel/suite/ui'

/** Every hit in one fixture file placed where the guard covers it. */
function hitsOf(source: string, file = `${UI}/fixture.tsx`): Hit[] {
  const root = tmpDir('i18n')
  writeTree(root, { [file]: source })
  return findHits(root, [file])
}

const texts = (source: string): string[] => hitsOf(source).map((h) => `${h.kind}: ${h.text}`)

describe('the extractor', () => {
  it('finds JSX text and skips expressions, entities, numbers and punctuation', () => {
    assert.deepEqual(
      texts(
        [
          'export const A = () => (',
          '  <div>',
          '    <p>Hello   world</p>',
          '    <p>{count}</p>',
          '    <p>&nbsp;&middot;</p>',
          '    <p>12 · 3</p>',
          '    <b>OK</b>',
          '    <i>a</i>',
          '  </div>',
          ')',
        ].join('\n'),
      ),
      ['jsx-text: Hello world', 'jsx-text: OK'],
    )
  })

  it('finds text-bearing attributes with a string value and skips the rest', () => {
    assert.deepEqual(
      texts(
        [
          'export const A = () => (',
          '  <input title="Close it" aria-label="Search" placeholder="Name" alt="Logo" label="Kind" aria-description="Hint"',
          '    className="field wide" href="/a b" data-x="a b" id="main" what="Loading mail" type="text" />',
          ')',
        ].join('\n'),
      ),
      [
        'jsx-attr: title="Close it"',
        'jsx-attr: aria-label="Search"',
        'jsx-attr: placeholder="Name"',
        'jsx-attr: alt="Logo"',
        'jsx-attr: label="Kind"',
        'jsx-attr: aria-description="Hint"',
        'jsx-attr: what="Loading mail"',
      ].map((t) => t.replace(/^(jsx-attr): \S+="(.*)"$/, '$1: $2')),
    )
  })

  it('finds strings handed to message sinks, also one word in lower case', () => {
    assert.deepEqual(
      texts(
        ["notify('saved')", 'window.confirm("Delete it?")', "setError('x')", "prompt('name')", "alert('oops')"].join(
          '\n',
        ),
      ),
      ['literal: saved', 'literal: Delete it?', 'literal: name', 'literal: oops'],
    )
  })

  it('finds sentence-like literals and skips comparisons, technical calls and tokens', () => {
    assert.deepEqual(
      texts(
        [
          "const a = 'Save changes'",
          "const b = 'two words'",
          "const c = 'Cancel'",
          "const d = 'ok'",
          "if (x === 'Not found') y()",
          "if ('Not found' !== x) y()",
          "switch (x) { case 'Not found': break }",
          "const e = a['Some key']",
          "const f = list.includes('two words')",
          "const g = await import('some module')",
          "const h = 'https://example.com/x y'",
          "const i = '/api/v1 things'",
          "const j = 'Mailbox/set'",
          "const k = 'Ctrl+Enter'",
          "const l = 'plain'",
          "const m = type === 'Archive' ? 'Move it' : 'Keep it'",
          'const n = "it\'s fine here"',
        ].join('\n'),
      ),
      [
        'literal: Save changes',
        'literal: two words',
        'literal: Cancel',
        'literal: Archive',
        'literal: Move it',
        'literal: Keep it',
        "literal: it's fine here",
      ].filter((t) => t !== 'literal: Archive'),
    )
  })

  it('finds template literals that read as a sentence, also a unit after a number', () => {
    assert.deepEqual(
      texts(
        [
          // biome-ignore-start lint/suspicious/noTemplateCurlyInString: TypeScript source under test
          'const a = `Delete ${name}`',
          'const b = `${n} items`',
          'const c = `${n} min`',
          'const d = `alert-${id}-${kind}`',
          'const e = `/api/${id}`',
          'const f = `${a}px ${b}px`',
          'const g = `plain sentence here`',
          'const h = `${a}${b}`',
          // biome-ignore-end lint/suspicious/noTemplateCurlyInString: TypeScript source under test
        ].join('\n'),
      ),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
      ['Delete ${name}', '${n} items', '${n} min', 'plain sentence here'].map((text) => `template: ${text}`),
    )
  })

  it('skips strings inside attributes that are not text, also in templates and ternaries', () => {
    assert.deepEqual(
      texts(
        [
          // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
          'export const A = () => <b className={`btn ${on ? "is on" : "is off"}`} style={{ font: "12px sans" }} title={`Open ${x}`} />',
        ].join('\n'),
      ),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
      ['template: Open ${x}'],
    )
  })

  it('keys a hit by the line its text starts on, with columns counted in code points', () => {
    const hits = hitsOf(
      [
        'export const A = () => (',
        '  <p>',
        '    😀 Hello there',
        '  </p>',
        ')',
        "const x = '😀 Hi there' + 'Save it'",
      ].join('\n'),
    )
    assert.deepEqual(
      hits.map((h) => [h.line, h.text, h.source]),
      [
        [3, '😀 Hello there', '😀 Hello there'],
        [6, '😀 Hi there', "const x = '😀 Hi there' + 'Save it'"],
        [6, 'Save it', "const x = '😀 Hi there' + 'Save it'"],
      ],
    )
  })

  it('lists no hit in a file without text', () => {
    assert.deepEqual(hitsOf("export const a = 1\nexport const b = ['x']\n"), [])
  })
})

describe('the locale rules', () => {
  const kinds = (source: string): string[] => hitsOf(source).map((h) => `${h.kind}: ${h.text}`)

  it('flags Intl formatters built where the module loads, not inside functions', () => {
    assert.deepEqual(
      kinds(
        [
          "const a = new Intl.DateTimeFormat('fr-CA')",
          'export const b = new Intl.NumberFormat(locale)',
          'const c = { d: new Intl.Collator(locale) }',
          'class K { static e = new Intl.Collator(locale) }',
          'function f(l: string) { return new Intl.DateTimeFormat(l) }',
          'const g = (l: string) => new Intl.NumberFormat(l)',
          'class M { n(l: string) { return new Intl.Collator(l) } get o() { return new Intl.Collator() } }',
          'const h = { p(l: string) { return new Intl.Collator(l) } }',
          'const q = new Intl.PluralRules(locale)',
        ].join('\n'),
      ),
      [
        "module-intl: new Intl.DateTimeFormat('fr-CA')",
        'module-intl: new Intl.NumberFormat(locale)',
        'module-intl: new Intl.Collator(locale)',
        'module-intl: new Intl.Collator(locale)',
      ],
    )
  })

  it('flags date, time and number text and comparisons that take no locale', () => {
    assert.deepEqual(
      kinds(
        [
          'a.toLocaleString()',
          'a.toLocaleDateString(undefined, { month: "short" })',
          'a.toLocaleTimeString([], { hour: "2-digit" })',
          'a.toLocaleString(undefined)',
          'a.toLocaleString(locale)',
          "a.toLocaleDateString('fr-CA', { month: 'short' })",
          'a.toLocaleTimeString(localeTag(), { hour: "2-digit" })',
          'a.localeCompare(b)',
          'a.localeCompare(b, undefined, { numeric: true })',
          'a.localeCompare(b, locale)',
          'a.localeCompare(b, locale, { numeric: true })',
          'a.localeCompare(pick(b, c), fn(d, e))',
          "a.localeCompare('x, y')",
          "a.localeCompare('it\\'s, ok', locale)",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
          'a.toLocaleString(`${x}`, { month: "short" })',
        ].join('\n'),
      ),
      [
        'locale-call: a.toLocaleString()',
        'locale-call: a.toLocaleDateString(undefined, { month: "short" })',
        'locale-call: a.toLocaleTimeString([], { hour: "2-digit" })',
        'locale-call: a.toLocaleString(undefined)',
        'locale-call: a.localeCompare(b)',
        'locale-call: a.localeCompare(b, undefined, { numeric: true })',
        "locale-call: a.localeCompare('x, y')",
      ],
    )
  })

  it('flags a hard-coded English locale and nothing else that looks like one', () => {
    assert.deepEqual(
      kinds(
        [
          "const a = 'en-US'",
          'const b = { locale: "en-GB" }',
          "const c = ['en-US', 'fr-CA', 'en-US-u-hc-h23']",
          "const d = 'en'",
          'const e = `en-US`',
        ].join('\n'),
      ),
      ["locale-literal: 'en-US'", 'locale-literal: "en-GB"', "locale-literal: 'en-US'"],
    )
  })
})

const hit = (file: string, source: string): Hit => ({ file, line: 1, kind: 'literal', text: source, source })

describe('allowed.json review', () => {
  it('allows every hit of a pending file and a hit by its line text', () => {
    const hits = [hit('a.tsx', 'one'), hit('a.tsx', 'two'), hit('b.tsx', 'three')]
    const allowed: Allowed[] = [
      { file: 'a.tsx', pending: 'WM-A' },
      { file: 'b.tsx', text: 'three', why: 'brand' },
    ]
    assert.deepEqual(review(hits, allowed), { unreviewed: [], stale: [], stalePending: [] })
    assert.deepEqual(review(hits, []).unreviewed, hits)
  })

  it('reports a permanent entry that matches nothing and a pending entry that allows nothing', () => {
    const hits = [hit('a.tsx', 'one'), hit('c.tsx', 'five')]
    const allowed: Allowed[] = [
      { file: 'a.tsx', text: 'one', why: 'brand' },
      { file: 'a.tsx', pending: 'WM-A' },
      { file: 'b.tsx', text: 'gone', why: 'brand' },
      { file: 'b.tsx', pending: 'WM-B' },
      { file: 'c.tsx', pending: 'WM-C' },
    ]
    const result = review(hits, allowed)
    assert.deepEqual(result.stale, [{ file: 'b.tsx', text: 'gone', why: 'brand' }])
    assert.deepEqual(result.stalePending, [
      { file: 'a.tsx', pending: 'WM-A' },
      { file: 'b.tsx', pending: 'WM-B' },
    ])
  })

  it('refuses an entry without a reason, an unknown package, a second pending entry and a missing file', () => {
    const root = tmpDir('i18n-allowed')
    writeTree(root, { 'a.tsx': '', 'b.tsx': '' })
    const problems = allowedProblems(root, [
      { file: 'a.tsx', text: 'x', why: ' ' },
      { file: 'a.tsx', pending: 'NOPE' },
      { file: 'b.tsx', pending: 'WM-A' },
      { file: 'b.tsx', pending: 'WM-B' },
      { file: 'gone.tsx', pending: 'WM-A' },
    ])
    assert.deepEqual(problems, [
      'no why in tools/i18n/allowed.json: a.tsx: x',
      'unknown package in tools/i18n/allowed.json: a.tsx (NOPE)',
      'two pending entries in tools/i18n/allowed.json: b.tsx',
      'no such file in tools/i18n/allowed.json: gone.tsx',
    ])
  })
})

describe('english-only list', () => {
  it('fails a file that imports the catalog, an entry without a reason and a glob without files', () => {
    const root = tmpDir('i18n-english')
    writeTree(root, {
      'src/a.ts': "import { t } from 'haraka/i18n'\n",
      'src/b.ts': "const m = await import('./b.i18n.ts')\n",
      'src/c.ts': "export const ok = 'i18n is a word here'\n",
      'src/d/e.ts': "export { x } from '#i18n'\n",
    })
    const entries: EnglishOnly[] = [
      { file: 'src/a.ts', reason: 'CLI' },
      { file: 'src/b.ts', reason: '' },
      { file: 'src/c.ts', reason: 'CLI' },
      { file: 'src/d/**/*.ts', reason: 'CLI' },
      { file: 'src/none/**/*.ts', reason: 'CLI' },
    ]
    assert.deepEqual(englishOnlyProblems(root, entries), [
      'english-only file imports i18n: src/a.ts',
      'no reason in tools/i18n/english-only.json: src/b.ts',
      'english-only file imports i18n: src/b.ts',
      'english-only file imports i18n: src/d/e.ts',
      'stale entry in tools/i18n/english-only.json: src/none/**/*.ts',
    ])
  })

  it('leaves english-only files out of the scan', () => {
    const root = tmpDir('i18n-covered')
    writeTree(root, { [`${UI}/a.tsx`]: '', [`${UI}/b.tsx`]: '' })
    assert.deepEqual(coveredFiles(root, [{ file: `${UI}/b.tsx`, reason: 'x' }]), [`${UI}/a.tsx`])
  })

  it('leaves the catalogs out: they are the text that the guard asks for', () => {
    const root = tmpDir('i18n-catalogs')
    writeTree(root, {
      [`${UI}/a.tsx`]: '',
      [`${UI}/mail.i18n.ts`]: "export const en = { hello: 'Hello world' }\n",
      [`${UI}/mail.fr-CA.ts`]: "export default { hello: 'Bonjour le monde' }\n",
      [`${UI}/mail.fr.ts`]: '',
    })
    assert.deepEqual(coveredFiles(root, []), [`${UI}/a.tsx`, `${UI}/mail.fr.ts`])
  })
})

/** Packages of docs/plans/i18n.md whose branch is not merged yet. Empty this list when the last one lands. */
const UNMERGED: readonly string[] = ['MC-4']

describe('tools/i18n/allowed.json', () => {
  it('keeps no pending entry for a package that is merged', () => {
    const pending = loadAllowed().filter((e): e is Pending => 'pending' in e)
    assert.deepEqual(
      pending.filter((e) => !UNMERGED.includes(e.pending)).map((e) => `${e.file} (${e.pending})`),
      [],
    )
  })
})

describe('the guard', () => {
  it('fails on a literal nobody allowed and passes once it is allowed', () => {
    const root = tmpDir('i18n-main')
    writeTree(root, { [`${UI}/a.tsx`]: 'export const A = () => <p>Hello world</p>\n' })
    const lines: string[] = []
    assert.equal(
      main(root, (l) => lines.push(l), [], []),
      1,
    )
    assert.deepEqual(lines, [`jsx-text: ${UI}/a.tsx:1 export const A = () => <p>Hello world</p>`])
    assert.equal(
      main(root, () => {}, [{ file: `${UI}/a.tsx`, pending: 'WM-A' }], []),
      0,
    )
    const stale: string[] = []
    writeTree(root, { [`${UI}/a.tsx`]: 'export const A = () => <p>{x}</p>\n' })
    assert.equal(
      main(root, (l) => stale.push(l), [{ file: `${UI}/a.tsx`, pending: 'WM-A' }], []),
      1,
    )
    assert.deepEqual(stale, [`stale pending entry in tools/i18n/allowed.json: ${UI}/a.tsx (WM-A)`])
  })

  it('reports a stale permanent entry and a problem with the lists', () => {
    const root = tmpDir('i18n-lists')
    writeTree(root, { [`${UI}/a.tsx`]: 'export const A = () => <p>{x}</p>\n' })
    const lines: string[] = []
    const gone = { file: `${UI}/a.tsx`, text: 'Gone', why: 'brand' }
    assert.equal(
      main(root, (l) => lines.push(l), [gone], [{ file: 'nowhere.ts', reason: 'CLI' }]),
      1,
    )
    assert.deepEqual(lines, [
      `stale entry in tools/i18n/allowed.json: ${UI}/a.tsx: Gone`,
      'stale entry in tools/i18n/english-only.json: nowhere.ts',
    ])
  })

  it('finds no literal in the covered files that tools/i18n/allowed.json does not list, and no stale entry', () => {
    const lines: string[] = []
    const code = main(ROOT, (l) => lines.push(l))
    assert.deepEqual(lines, [])
    assert.equal(code, 0)
  })
})
