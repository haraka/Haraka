import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { Catalog } from '../../packages/kernel/haraka/src/i18n/index.ts'
import type { BannedEntry, GlossaryRow } from '../../tools/i18n/catalog.ts'
import { type Deps, main, pageName, run, statusTable, stampTwin, withoutComments } from '../../tools/docs-l10n/check.ts'
import { parseFrontMatter, stamp } from '../../tools/docs-l10n/front-matter.ts'
import { plain, render } from '../../tools/docs-l10n/inline.ts'
import { buildLabelCatalog, extractLabels, normalizeLabel } from '../../tools/docs-l10n/labels.ts'
import { codeBlocks, hashes, headings, parse, slug, squash, tables } from '../../tools/docs-l10n/markdown.ts'
import { type Scope, scopeProblems } from '../../tools/docs-l10n/scope.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

const ROOT = path.join(import.meta.dirname, '../..')
const NB = '\u00a0'

const ONLY_OTHER = [{ pages: 'other/**', reason: 'internals' }]

const scope = (over: Partial<Scope> = {}): Scope => ({
  tiers: { '1': { required: false } },
  codeComments: 'english',
  englishOnlyNote: 'en anglais',
  labels: { drift: 'warn', external: [] },
  pages: { 'guide/a.md': 1 },
  english: [
    { pages: 'other/**', reason: 'internals' },
    { pages: 'guide/b.md', reason: 'reference' },
  ],
  ...over,
})

const banned: BannedEntry[] = [
  {
    id: 'fr.term.email',
    pattern: '(?<!\\p{L})e-?mails?(?!\\p{L})',
    flags: 'iu',
    use: 'courriel',
    reason: 'OQLF',
    allow: [],
  },
]
const glossary: GlossaryRow[] = [
  { en: 'junk', fr: 'pourriel', forbidden: ['spam'], partOfSpeech: 'noun', note: '', source: 'test' },
]
const NO_CATALOG: Pick<Deps, 'catalog'> = { catalog: undefined }
const deps = (over: Partial<Deps> = {}): Deps => ({ scope: scope(), banned, glossary, ...NO_CATALOG, ...over })

const EN = `# Guide

Intro text.

## Install

Run it.

\`\`\`sh
npm i haraka
\`\`\`

## Backups

Keep copies. See [the other page](b.md#top-part) and [the site](https://example.com/x).
`

const FM = (status = 'machine', extra = '') =>
  `---\nstatus: ${status}\ntranslatedBy: agent-a\n${status === 'machine' ? '' : 'reviewedBy: agent-b\n'}${extra}---\n`

const FR = `# Guide

Texte d’introduction.

## Installer {#install}

Lancez-le.

\`\`\`sh
npm i haraka
\`\`\`

## Sauvegardes {#backups}

Gardez des copies. Voir [l’autre page](../../guide/b.md#top-part) (en anglais) et [le site](https://example.com/x).
`

/** A temp repo root with docs/guide/a.md, docs/guide/b.md (English only) and the given extra files. */
function repo(files: Record<string, string> = {}): string {
  const root = tmpDir('docs-l10n')
  writeTree(root, {
    'docs/guide/a.md': EN,
    'docs/guide/b.md': '# B\n\n## Top part\n\nText.\n',
    'docs/other/x.md': '# X\n',
    ...files,
  })
  return root
}

/** The twin docs/fr-CA/guide/a.md of `fr` under `frontMatter`, stamped against the English page. */
function twin(root: string, fr = FR, frontMatter = FM(), page = 'guide/a.md'): void {
  writeTree(root, { [`docs/fr-CA/${page}`]: frontMatter + fr })
  stampTwin(root, page)
}

const only = (root: string, d: Deps = deps()) => run(root, d)

/** The problems of the page `a`: its path shortened and its line numbers counted from the body of the twin. */
function view(root: string, d: Deps = deps()): string[] {
  const text = fs.readFileSync(path.join(root, 'docs/fr-CA/guide/a.md'), 'utf8')
  const head = text.slice(0, text.indexOf('# ')).split('\n').length - 1
  return only(root, d).problems.map((p) =>
    p.replace('docs/fr-CA/guide/a.md', 'a').replace(/^a:(\d+)/, (_, n) => `a:${Number(n) - head}`),
  )
}

describe('the Markdown reader', () => {
  it('reads headings with GitHub anchors, explicit ids and repeated headings', () => {
    const doc = parse('# Title `x`\n\n## Same\n\n## Same\n\n### Zażółć gęślą {#custom}\n\n####### not a heading\n')
    assert.deepEqual(
      headings(doc).map((h) => [h.level, h.text, h.id]),
      [
        [1, 'Title `x`', 'title-x'],
        [2, 'Same', 'same'],
        [2, 'Same', 'same-1'],
        [3, 'Zażółć gęślą', 'custom'],
      ],
    )
    assert.equal(slug('A & B: c_d - e'), 'a--b-c_d---e')
  })

  it('reads fenced code with its language, also indented in a list and with tildes', () => {
    const doc = parse(
      '- item\n\n  ```ts\n  const a = 1\n    b()\n  ```\n\n~~~\nplain\n~~~\n````md\n```\ninner\n```\n````\n',
    )
    assert.deepEqual(
      codeBlocks(doc).map((c) => [c.lang, c.code]),
      [
        ['ts', 'const a = 1\n  b()'],
        ['', 'plain'],
        ['md', '```\ninner\n```'],
      ],
    )
  })

  it('joins wrapped lines, splits list items and quotes, and drops rules', () => {
    const doc = parse(
      'First line\nsecond   line\n\n- one\n  wrapped\n- two\n1. three\n\n> quoted\n> more\n\n---\n\n<div>html</div>\n',
    )
    assert.deepEqual(
      doc.blocks.map((b) =>
        b.kind === 'heading' || b.kind === 'code' || b.kind === 'row' ? b.kind : `${b.kind}: ${b.text}`,
      ),
      [
        'paragraph: First line second line',
        'item: one wrapped',
        'item: two',
        'item: three',
        'quote: quoted more',
        'html: <div>html</div>',
      ],
    )
  })

  it('counts the columns and rows of tables and ignores the separator row', () => {
    const doc = parse('| a | b `x|y` |\n| --- | :-: |\n| 1 | 2 \\| 3 |\n\ntext\n\n| only |\n|---|\n')
    assert.deepEqual(tables(doc), [
      { line: 1, columns: 3, rows: 2 },
      { line: 7, columns: 1, rows: 1 },
    ])
    assert.deepEqual(parse('| a \\| b | c |\n').blocks[0], {
      kind: 'row',
      line: 1,
      cells: ['a | b', 'c'],
      separator: false,
    })
  })

  it('reads front matter apart from the body', () => {
    assert.equal(parse('---\ntitle: X\n---\n# T\n').frontMatter, 'title: X')
    assert.equal(parse('# T\n').frontMatter, undefined)
    assert.equal(parse('---\nnever closed\n# T\n').frontMatter, undefined)
  })

  it('hashes the text, not the wrapping, and names the section that changed', () => {
    const base = hashes(parse(EN))
    const wrapped = hashes(parse(EN.replace('Keep copies. See', 'Keep copies.\nSee').replace('  ', ' ')))
    assert.equal(wrapped.sourceHash, base.sourceHash)
    assert.notEqual(hashes(parse(EN.replace('Run it.', `Run${NB}it.`))).sourceHash, base.sourceHash)
    const edited = hashes(parse(EN.replace('Run it.', 'Run it twice.')))
    assert.notEqual(edited.sourceHash, base.sourceHash)
    const changed = [...edited.sections].filter(([id, h]) => base.sections.get(id) !== h).map(([id]) => id)
    assert.deepEqual(changed, ['install'])
    assert.deepEqual([...base.sections.keys()], ['guide', 'install', 'backups'])
    assert.notEqual(hashes(parse(EN.replace('npm i', 'npm ci'))).sourceHash, base.sourceHash)
    assert.equal(hashes(parse('text before\n\n# T\n')).sections.has('_preamble'), true)
  })

  it('squashes white space including no-break spaces', () => {
    assert.equal(squash(`  a ${NB}b\n c\u202fd  `), 'a b c d')
  })
})

describe('inline Markdown', () => {
  it('removes markup and records emphasis spans, links and code', () => {
    const r = render('See **From → New** and *Turn on* [a `l]k`](x.md#y) ![img](i.png) `code` a_b \\*lit\\*', 'keep')
    assert.equal(r.text, 'See From → New and Turn on a l]k  code a_b *lit*')
    assert.deepEqual(
      r.spans.map((s) => [s.kind, r.text.slice(s.start, s.end)]),
      [
        ['bold', 'From → New'],
        ['italic', 'Turn on'],
      ],
    )
    assert.deepEqual(r.links, [
      { text: 'a l]k', target: 'x.md#y', image: false },
      { text: 'img', target: 'i.png', image: true },
    ])
    assert.deepEqual(r.codes, ['l]k', 'code'])
  })

  it('replaces code spans, URLs and addresses with a word, or drops the code', () => {
    const text = 'Use `a b` at https://x.test/p?q=1. Mail me@x.org, <https://y.test> or <b>bold</b> (http://z.test).'
    assert.equal(plain(text, 'token'), 'Use x at x. Mail x, x or bold (x).')
    assert.equal(plain('a `b` c', 'drop'), 'a  c')
    assert.deepEqual(
      render(text).links.map((l) => l.target),
      ['https://x.test/p?q=1', 'https://y.test', 'http://z.test'],
    )
  })

  it('reads underscore emphasis only at word edges, and keeps lone markers and brackets', () => {
    const r = render('_Settings → Back_ and snake_case_name and 2 * 3 and [not a link] and a ` b')
    assert.equal(r.text, 'Settings → Back and snake_case_name and 2 * 3 and [not a link] and a ` b')
    assert.deepEqual(
      r.spans.map((s) => s.kind),
      ['italic'],
    )
    assert.equal(plain('**bold with *nested* text**'), 'bold with nested text')
    assert.equal(plain('<b'), '<b')
    assert.equal(plain('[a](b.md "title") and [c](<d e.md>) and [x](y(1).md)'), 'a and c and x')
    assert.deepEqual(
      render('[a](b.md "title") [c](<d e.md>) [x](y(1).md)').links.map((l) => l.target),
      ['b.md', 'd e.md', 'y(1).md'],
    )
  })
})

describe('front matter', () => {
  it('stamps the hashes at the top and keeps every other key', () => {
    const source = '---\ntitle: "T"\nsourceHash: old\nsections:\n  "a": "1"\nstatus: machine\n---\n# T\n'
    const out = stamp(source, hashes(parse('# T\n\n## S\n')))
    const fm = parseFrontMatter(parse(out).frontMatter)
    assert.deepEqual(fm.keys, ['sourceHash', 'sections', 'title', 'status'])
    assert.deepEqual([...fm.sections.keys()], ['t', 's'])
    assert.equal(fm.values.get('title'), 'T')
    assert.ok(out.endsWith('---\n# T\n'))
    assert.ok(stamp('# T\n', hashes(parse('# T\n'))).startsWith('---\nsourceHash: "'))
  })
})

describe('scope.json', () => {
  it('finds a page that is unclassified, claimed twice, missing, or has a bad tier or a stale glob', () => {
    const root = repo({ 'docs/guide/c.md': '# C\n' })
    const docs = path.join(root, 'docs')
    assert.deepEqual(
      scopeProblems(docs, scope({ pages: { 'guide/a.md': 1, 'guide/b.md': 1, 'guide/c.md': 1 }, english: ONLY_OTHER })),
      [],
    )
    assert.deepEqual(scopeProblems(docs, scope()), ['scope.json: docs/guide/c.md is in neither pages nor english'])
    const problems = scopeProblems(
      docs,
      scope({
        pages: { 'guide/a.md': 3, 'guide/b.md': 1, 'guide/c.md': 1, 'guide/gone.md': 1 },
        english: [
          { pages: 'other/**', reason: '' },
          { pages: 'guide/c.md', reason: 'x' },
          { pages: 'nothing/**', reason: 'x' },
        ],
      }),
    )
    assert.deepEqual(problems, [
      'scope.json: page "guide/a.md" has tier 3, which tiers does not list',
      'scope.json: page "guide/gone.md" does not exist in docs/',
      'scope.json: english "other/**" has no reason',
      'scope.json: english "nothing/**" matches no page',
      'scope.json: docs/guide/c.md is claimed twice: pages "guide/c.md", english "guide/c.md"',
    ])
  })

  it('ignores the fr-CA tree when it classifies pages', () => {
    const root = repo({ 'docs/fr-CA/guide/a.md': FM() + FR })
    assert.deepEqual(
      scopeProblems(
        path.join(root, 'docs'),
        scope({ pages: { 'guide/a.md': 1, 'guide/b.md': 1 }, english: ONLY_OTHER }),
      ),
      [],
    )
  })
})

describe('twins in the tree', () => {
  it('lets a missing twin pass until its tier is required', () => {
    const root = repo()
    const base = scope({ pages: { 'guide/a.md': 1, 'guide/b.md': 1 }, english: ONLY_OTHER })
    const open = only(root, deps({ scope: base }))
    assert.deepEqual(open.problems, [])
    assert.deepEqual(
      open.pages.map((p) => [p.page, p.state]),
      [
        ['guide/a.md', 'missing'],
        ['guide/b.md', 'missing'],
      ],
    )
    const required = only(root, deps({ scope: { ...base, tiers: { '1': { required: true } } } }))
    assert.deepEqual(required.problems, [
      'docs/fr-CA/guide/a.md: missing; tier 1 requires a twin of docs/guide/a.md',
      'docs/fr-CA/guide/b.md: missing; tier 1 requires a twin of docs/guide/b.md',
    ])
  })

  it('fails a twin whose English page is gone, or that is not in scope', () => {
    const root = repo({ 'docs/fr-CA/guide/gone.md': FM() + FR, 'docs/fr-CA/other/x.md': FM() + FR })
    assert.deepEqual(only(root).problems, [
      'docs/fr-CA/guide/gone.md: the English page docs/guide/gone.md does not exist; delete the twin',
      'docs/fr-CA/other/x.md: docs/other/x.md is not in scope.json pages; add it or delete the twin',
    ])
  })

  it('passes a stamped twin that matches', () => {
    const root = repo()
    twin(root)
    const result = only(root)
    assert.deepEqual(result.problems, [])
    assert.deepEqual(
      result.pages.map((p) => [p.page, p.state, p.status]),
      [['guide/a.md', 'ok', 'machine']],
    )
  })
})

describe('freshness', () => {
  it('names the changed sections, and skips the comparisons against English while stale', () => {
    const root = repo()
    twin(root)
    fs.writeFileSync(
      path.join(root, 'docs/guide/a.md'),
      EN.replace('Run it.', 'Run it twice.').replace('## Backups', '## Backups and more'),
    )
    const result = only(root)
    assert.equal(result.pages[0]?.state, 'stale')
    assert.equal(result.problems.length, 1)
    const [problem] = result.problems
    assert.match(
      problem as string,
      /^docs\/fr-CA\/guide\/a\.md: freshness: docs\/guide\/a\.md changed since the twin was stamped/,
    )
    assert.match(
      problem as string,
      /changed: "Install" \(#install\), "Backups and more" \(#backups-and-more\), #backups \(removed\);/,
    )
    assert.match(problem as string, /npm run docs:l10n -- --stamp guide\/a\.md$/)
  })

  it('asks for a stamp when there is no hash, and lists all sections when the twin lists none', () => {
    const root = repo({ 'docs/fr-CA/guide/a.md': FM() + FR })
    assert.deepEqual(only(root).problems, [
      'docs/fr-CA/guide/a.md: front matter: missing "sourceHash"',
      'docs/fr-CA/guide/a.md: freshness: no sourceHash; once the twin matches docs/guide/a.md, run npm run docs:l10n -- --stamp guide/a.md',
    ])
    writeTree(root, { 'docs/fr-CA/guide/a.md': `${FM('machine', 'sourceHash: "000000000000"\n')}${FR}` })
    assert.match(only(root).problems.join('\n'), /changed: all sections \(the twin lists none\);/)
  })

  it('still reports typography while stale, because it needs no English text', () => {
    const root = repo()
    twin(root, FR.replace('Lancez-le.', 'Lancez-le !'))
    fs.writeFileSync(path.join(root, 'docs/guide/a.md'), `${EN}\n## Extra\n\nMore.\n`)
    assert.deepEqual(
      only(root).problems.map((p) => p.split(': ')[1]),
      ['freshness', 'typography'],
    )
  })
})

describe('front matter of a twin', () => {
  it('needs status, translatedBy and a reviewer who is another session', () => {
    const root = repo()
    twin(root, FR, '---\nstatus: draft\n---\n')
    assert.deepEqual(only(root).problems, [
      'docs/fr-CA/guide/a.md: front matter: missing "translatedBy"',
      'docs/fr-CA/guide/a.md: front matter: status "draft" must be machine, reviewed, community',
    ])
    twin(root, FR, '---\nstatus: reviewed\ntranslatedBy: x\n---\n')
    assert.deepEqual(only(root).problems, ['docs/fr-CA/guide/a.md: front matter: status reviewed needs "reviewedBy"'])
    twin(root, FR, '---\nstatus: community\ntranslatedBy: x\nreviewedBy: x\n---\n')
    assert.deepEqual(only(root).problems, [
      'docs/fr-CA/guide/a.md: front matter: "reviewedBy" must differ from "translatedBy" (x)',
    ])
    twin(root, FR, FM('reviewed'))
    assert.deepEqual(only(root).problems, [])
  })

  it('keeps the front matter keys of the English page and no others', () => {
    const root = repo({ 'docs/guide/a.md': `---\ntitle: Guide\norder: 1\n---\n${EN}` })
    twin(root, FR, FM('machine', 'title: Guide FR\nextra: 1\n'))
    assert.deepEqual(only(root).problems, [
      "docs/fr-CA/guide/a.md: front matter: keys must equal the English page's (title, order); missing order; extra extra",
    ])
  })
})

describe('structure', () => {
  const problemsOf = (fr: string, english = EN, files: Record<string, string> = {}, d: Deps = deps()) => {
    const root = repo({ 'docs/guide/a.md': english, ...files })
    twin(root, fr)
    return view(root, d)
  }

  it('passes the French fixture', () => {
    assert.deepEqual(problemsOf(FR), [])
  })

  it('wants the anchor of the English heading, and says what to write', () => {
    assert.deepEqual(problemsOf(FR.replace(' {#install}', '')), [
      'a:5: structure: heading 2 is "## Installer" (#installer), English has "## Install" (#install); write "## Installer {#install}"',
    ])
    assert.deepEqual(problemsOf(FR.replace('## Sauvegardes {#backups}', '### Sauvegardes {#backups}')), [
      'a:13: structure: heading 3 is "### Sauvegardes" (#backups), English has "## Backups" (#backups)',
    ])
    assert.deepEqual(problemsOf(FR.replace('## Sauvegardes {#backups}\n', '')).slice(0, 1), [
      'a: structure: the twin has 2 headings, the English page 3',
    ])
  })

  it('wants the same code blocks: count, language and text', () => {
    assert.deepEqual(problemsOf(FR.replace('npm i haraka', 'npm i haraka-suite')), [
      'a:9: structure: code block 1 (sh) differs from the English one at line 1 expected "npm i haraka", found "npm i haraka-suite"',
    ])
    assert.deepEqual(problemsOf(FR.replace('```sh', '```bash')), [
      'a:9: structure: code block 1 is tagged "bash", English has "sh"',
    ])
    assert.deepEqual(problemsOf(FR.replace('```sh\nnpm i haraka\n```\n\n', '')), [
      'a: structure: the twin has 0 code blocks, the English page 1',
    ])
  })

  it('lets code comments differ only when scope.json says so', () => {
    const english = EN.replace('npm i haraka', '# install it\nnpm i haraka # now\n// c\n-- sql')
    const french = FR.replace('npm i haraka', '# installez-le\nnpm i haraka # maintenant\n// c2\n-- sql2')
    assert.equal(problemsOf(french, english).length, 1)
    assert.deepEqual(problemsOf(french, english, {}, deps({ scope: scope({ codeComments: 'translated' }) })), [])
    assert.equal(withoutComments('a # b\n  # c\nd'), 'a\n\nd')
  })

  it('wants the same tables', () => {
    const english = `${EN}\n| a | b |\n|---|---|\n| 1 | 2 |\n`
    assert.deepEqual(problemsOf(`${FR}\n| a | b |\n|---|---|\n| 1 | 2 |\n`, english), [])
    assert.deepEqual(problemsOf(`${FR}\n| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n`, english), [
      'a:17: structure: table 1 has 3 columns and 2 rows, English has 2 and 2',
    ])
    assert.deepEqual(problemsOf(FR, english), ['a: structure: the twin has 0 tables, the English page 1'])
  })

  it('wants the same inline code', () => {
    const english = `${EN}\nSet \`smtp.ini\` and \`[main] port\`.\n`
    assert.deepEqual(problemsOf(`${FR}\nRéglez \`smtp.ini\` et \`[main] port\`.\n`, english), [])
    assert.deepEqual(problemsOf(`${FR}\nRéglez \`smtp.json\` et \`[main] port\`.\n`, english), [
      'a: structure: inline code missing from the twin: `smtp.ini`',
      'a: structure: inline code only in the twin: `smtp.json`',
    ])
  })
})

describe('links', () => {
  const problemsOf = (fr: string, files: Record<string, string> = {}, english = EN, d: Deps = deps()) => {
    const root = repo({ 'docs/guide/a.md': english, ...files })
    twin(root, fr)
    for (const file of Object.keys(files))
      if (file.startsWith('docs/fr-CA/')) stampTwin(root, file.slice('docs/fr-CA/'.length))
    return view(root, d)
  }

  it('wants the English page with a note while no twin exists', () => {
    assert.deepEqual(problemsOf(FR.replace(' (en anglais)', '')), [
      'a:15: links: ../../guide/b.md#top-part is an English page: follow the link with "(en anglais)"',
    ])
    assert.deepEqual(problemsOf(FR.replace('(en anglais)', 'Page (en anglais, en fait)')), [])
  })

  it('wants the twin once it exists', () => {
    const twinB = { 'docs/fr-CA/guide/b.md': `${FM()}# B\n\n## Haut {#top-part}\n\nTexte.\n` }
    const d = deps({ scope: scope({ pages: { 'guide/a.md': 1, 'guide/b.md': 1 }, english: ONLY_OTHER }) })
    const withTwin = FR.replace('../../guide/b.md#top-part', 'b.md#top-part').replace(' (en anglais)', '')
    assert.deepEqual(problemsOf(withTwin, twinB, EN, d), [])
    assert.deepEqual(problemsOf(FR, twinB, EN, d), [
      'a: links: the twin lacks the link b.md#top-part',
      'a: links: the twin links ../../guide/b.md#top-part, which English does not (or English points at the twin)',
    ])
  })

  it('resolves a link in a sub-folder from the twin, not from English', () => {
    const files = { 'docs/guide/sub/c.md': '# C\n' }
    const english = `${EN}\nSee [c](sub/c.md).\n`
    const d = deps({ scope: scope({ english: [...scope().english, { pages: 'guide/sub/**', reason: 'x' }] }) })
    assert.deepEqual(problemsOf(`${FR}\nVoir [c](../../guide/sub/c.md) (en anglais).\n`, files, english, d), [])
    assert.deepEqual(problemsOf(`${FR}\nVoir [c](sub/c.md) (en anglais).\n`, files, english, d), [
      'a: links: the twin lacks the link ../../guide/sub/c.md',
      'a: links: the twin links sub/c.md, which English does not (or English points at the twin)',
      'a:17: links: sub/c.md does not exist',
    ])
  })

  it('wants every link and URL of English, and no other', () => {
    assert.deepEqual(problemsOf(FR.replace('[le site](https://example.com/x)', 'le site')), [
      'a: links: the twin lacks the link https://example.com/x',
    ])
    assert.deepEqual(problemsOf(FR.replace('https://example.com/x', 'https://example.com/y')), [
      'a: links: the twin lacks the link https://example.com/x',
      'a: links: the twin links https://example.com/y, which English does not (or English points at the twin)',
    ])
  })

  it('checks that a fragment names a heading of the page it points at', () => {
    const wrong = problemsOf(FR.replace('#top-part', '#nowhere'))
    assert.deepEqual(
      wrong.filter((p) => p.includes('is not a heading')),
      ['a:15: links: #nowhere is not a heading of ../../guide/b.md'],
    )
  })

  it('checks a fragment link inside the page against the twin headings', () => {
    const english = `${EN}\nSee [install](#install).\n`
    assert.deepEqual(problemsOf(`${FR}\nVoir [installer](#install).\n`, {}, english), [])
    assert.deepEqual(
      problemsOf(`${FR}\nVoir [installer](#installer).\n`, {}, english).filter((p) => p.includes('is not a heading')),
      ['a:17: links: #installer is not a heading of a.md'],
    )
  })
})

describe('typography and wording of the prose', () => {
  const problemsOf = (fr: string, english = EN) => {
    const root = repo({ 'docs/guide/a.md': english })
    twin(root, fr)
    return view(root)
  }

  it('applies the French rules to prose', () => {
    assert.deepEqual(problemsOf(FR.replace('Texte d’introduction.', "Texte d'introduction : voilà !")), [
      "a:3: typography: use ’, not ' (Texte d'introduction : voilà !)",
      "a:3: typography: a no-break space goes before :, not a plain one (Texte d'introduction : voilà !)",
      "a:3: typography: no space before ! (Texte d'introduction : voilà !)",
    ])
    assert.deepEqual(
      problemsOf(FR.replace('Lancez-le.', `Lancez-le${NB}: «${NB}vite${NB}»${NB}!`)).filter((p) =>
        p.includes('no space'),
      ),
      [`a:7: typography: no space before ! (Lancez-le${NB}: «${NB}vite${NB}»${NB}!)`],
    )
  })

  it('accepts the no-break spaces of correct French and rejects the plain space before a colon', () => {
    const good = `Voici un mot${NB}: «${NB}x${NB}» et 12${NB}%.`
    assert.deepEqual(problemsOf(FR.replace('Lancez-le.', good)), [])
    assert.deepEqual(problemsOf(FR.replace('Lancez-le.', 'Voici un mot : « x » et 12 %.')), [
      'a:7: typography: a no-break space goes before :, not a plain one (Voici un mot : « x » et 12 %.)',
      'a:7: typography: a no-break space goes after « (Voici un mot : « x » et 12 %.)',
      'a:7: typography: a no-break space goes before » (Voici un mot : « x » et 12 %.)',
      'a:7: typography: a no-break space goes before % (Voici un mot : « x » et 12 %.)',
    ])
  })

  it('reads headings, list items, quotes and table cells as prose', () => {
    const body = (extra: string) => `${FR}\n${extra}\n`
    const english = `${EN}\n- item\n\n> quote\n\n| a |\n|---|\n| cell |\n`
    const bad = problemsOf(
      body("- point d'un item\n\n> citation d'un texte\n\n| a |\n|---|\n| d'une cellule |"),
      english,
    )
    assert.deepEqual(
      bad.map((p) => p.split(': ').slice(0, 2).join(': ')),
      ['a:17: typography', 'a:19: typography', 'a:23: typography'],
    )
    assert.deepEqual(problemsOf(FR.replace('## Sauvegardes {#backups}', "## L'ordre {#backups}")).length, 1)
  })

  it('does not look inside code, links, URLs or addresses', () => {
    const french = `${FR}\nVoir \`a: b?\`, https://example.com/a?b=1;c, [lien](../../guide/b.md#top-part) (en anglais), me@x.org et <https://x.test/?a>.\n`
    const english = `${EN}\nSee \`a: b?\`, https://example.com/a?b=1;c, [link](b.md#top-part), me@x.org and <https://x.test/?a>.\n`
    assert.deepEqual(problemsOf(french, english), [])
  })

  it('pairs the blocks of a section when both languages have the same shape, else reads the whole section', () => {
    const english = EN.replace('Run it.', 'Move it to junk.\n\nThen wait.')
    const shaped = FR.replace('Lancez-le.', 'Mettez-le au pourriel.\n\nAttendez, pas de spam ici.')
    assert.deepEqual(problemsOf(shaped, english), [])
    assert.deepEqual(problemsOf(FR.replace('Lancez-le.', 'Mettez-le au spam.\n\nAttendez.'), english), [
      'a:7: wording: glossary: "junk" is "pourriel", not "spam" (section "Installer" (#install))',
    ])
    const merged = FR.replace('Lancez-le.', 'Mettez-le au pourriel et attendez, pas de spam ici.')
    assert.deepEqual(problemsOf(merged, english), [
      'a:5: wording: glossary: "junk" is "pourriel", not "spam" (section "Installer" (#install))',
    ])
  })

  it('finds banned wording and a glossary term written the forbidden way', () => {
    assert.deepEqual(problemsOf(FR.replace('Lancez-le.', 'Lancez le e-mail.')), [
      'a:7: wording: fr.term.email: use courriel (Lancez le e-mail.)',
    ])
    const english = EN.replace('Run it.', 'Move it to junk.')
    assert.deepEqual(problemsOf(FR.replace('Lancez-le.', 'Mettez-le au spam.'), english), [
      'a:7: wording: glossary: "junk" is "pourriel", not "spam" (section "Installer" (#install))',
    ])
    assert.deepEqual(problemsOf(FR.replace('Lancez-le.', 'Mettez-le au pourriel.'), english), [])
    assert.deepEqual(problemsOf(FR.replace('Lancez-le.', 'Mettez-le au spam.')), [])
  })
})

describe('quoted UI labels', () => {
  const en: Catalog = {
    'tab.booking': 'Booking pages',
    'tab.notify': 'Notifications',
    'settings.label': 'Settings',
    'notify.on': 'Turn on notifications',
    'dup.a': 'Save',
    'dup.b': 'Save',
    open: 'Open…',
    count: { one: '{count} file', other: '{count} files' },
    hello: 'Hello {name}',
  }
  const fr: Catalog = {
    'tab.booking': 'Pages de réservation',
    'tab.notify': 'Notifications',
    'settings.label': 'Paramètres',
    'notify.on': 'Activer les notifications',
    'dup.a': 'Enregistrer',
    'dup.b': 'Sauvegarder',
    open: 'Ouvrir…',
    count: { one: '{count} fichier', other: '{count} fichiers' },
    hello: 'Bonjour {name}',
  }
  const catalog = buildLabelCatalog([
    { name: 'ns', en, fr },
    { name: 'ns2', en: { x: 'Unfinished' }, fr: undefined },
  ])

  it('builds the catalog by English text, pairing plural forms and skipping placeholders', () => {
    assert.deepEqual([...(catalog.get('Save')?.fr ?? [])], ['Enregistrer', 'Sauvegarder'])
    assert.deepEqual(catalog.get('Save')?.from, ['ns:dup.a', 'ns:dup.b'])
    assert.deepEqual([...(catalog.get('Open')?.fr ?? [])], ['Ouvrir'])
    assert.equal(catalog.has('Hello {name}'), false)
    assert.equal(catalog.has('{count} file'), false)
    assert.equal(catalog.get('Unfinished')?.fr.size, 0)
    assert.equal(normalizeLabel('  Open …: '), 'Open')
  })

  const labels = (text: string) => {
    const r = render(text)
    return extractLabels(r.text, r.spans, catalog).map((l) => [l.kind, ...l.segments].join(' | '))
  }

  it('finds path steps and spans, with the catalog choosing where a path starts and ends', () => {
    assert.deepEqual(labels('Open Settings → Booking pages to edit them.'), ['path | Settings | Booking pages'])
    assert.deepEqual(labels('Open Settings → Booking pages makes, edits'), ['path | Settings | Booking pages'])
    assert.deepEqual(labels('Go to Booking pages → Edit'), ['path | Booking pages | Edit'])
    assert.deepEqual(labels('(**Domains** → the domain, or x)'), ['path | Domains | the domain'])
    assert.deepEqual(labels('Settings → Notifications → *Turn on notifications* gives push.'), [
      'path | Settings | Notifications | Turn on notifications',
    ])
    assert.deepEqual(labels('Press **Save** or *Open* and _Settings → Booking pages_.'), [
      'path | Settings | Booking pages',
      'bold | Save',
      'italic | Open',
    ])
    assert.deepEqual(labels('A → B; Settings → Booking pages.'), ['path | A | B', 'path | Settings | Booking pages'])
    assert.deepEqual(labels('Settings → Gone makes one'), ['path | Settings | Gone makes one'])
    assert.deepEqual(labels('no arrows here'), [])
  })

  const ENGLISH_LABELS = `# Guide

Open Settings → Booking pages to edit them. Settings → Notifications → *Turn on notifications* gives push. Press **Save**
or **Open**. The *Unfinished* thing. Then Settings → Gone → *Turn on notifications*.
Settings → General → VPN & Device Management on iOS.
`
  const FR_LABELS = `# Guide

Ouvrez Paramètres → Pages de réservation pour les modifier. Paramètres → Notifications → *Activer les notifications* active
le push. Appuyez sur **Enregistrer** ou **Ouvrir**. La chose *Unfinished*. Puis Paramètres → Gone → *Activer les notifications*.
Réglages → Général → Gestion VPN et appareils sur iOS.
`
  const check = (
    french: string,
    drift: Scope['labels']['drift'] = 'warn',
    external: Scope['labels']['external'] = [],
    useCatalog = true,
  ) => {
    const root = repo({ 'docs/guide/a.md': ENGLISH_LABELS })
    twin(root, french)
    return only(
      root,
      deps({ catalog: useCatalog ? catalog : undefined, scope: scope({ labels: { drift, external } }) }),
    )
  }
  const NOT_GONE = [
    'docs/guide/a.md: labels: Gone (in "Settings → Gone → Turn on notifications") matches no catalog message',
    'docs/guide/a.md: labels: General (in "Settings → General → VPN & Device Management") matches no catalog message',
    'docs/guide/a.md: labels: VPN & Device Management (in "Settings → General → VPN & Device Management") matches no catalog message',
  ]

  it('passes when the twin quotes the catalog labels; drift in English is a warning', () => {
    const result = check(FR_LABELS)
    assert.deepEqual(result.problems, [])
    assert.deepEqual(result.warnings, NOT_GONE)
  })

  it('fails the twin that quotes another label than the catalog, by path and by span', () => {
    const renamed = check(FR_LABELS.replaceAll('Paramètres → Pages de réservation', 'Réglages → Pages'))
    assert.deepEqual(renamed.problems, [
      'docs/fr-CA/guide/a.md: labels: "Settings → Booking pages" is « Paramètres → Pages de réservation » in the catalog (ns:settings.label, ns:tab.booking); the twin does not quote it',
    ])
    assert.deepEqual(check(FR_LABELS.replace('**Enregistrer**', '**Sauvegarder**')).problems, [])
    assert.deepEqual(check(FR_LABELS.replace('**Enregistrer**', '**Garder**')).problems, [
      'docs/fr-CA/guide/a.md: labels: "Save" is « Enregistrer » in the catalog (ns:dup.a, ns:dup.b); the twin does not quote it',
    ])
    assert.equal(check(FR_LABELS.replace('**Ouvrir**', 'Ouvrir')).problems.length, 1)
  })

  it('reports drift as an error when scope.json says so, and honors external labels', () => {
    assert.deepEqual(check(FR_LABELS, 'error').problems, NOT_GONE)
    const external = [{ text: 'General → VPN & Device Management', reason: 'iOS' }]
    assert.deepEqual(check(FR_LABELS, 'warn', external).warnings, [NOT_GONE[0]])
    assert.deepEqual(check(FR_LABELS, 'warn', [...external, { text: 'Nowhere', reason: 'x' }]).problems, [
      'scope.json: labels.external "Nowhere" exempts no label of an in-scope page',
    ])
  })

  it('skips the label checks without a catalog', () => {
    const result = check(
      FR_LABELS.replaceAll('Paramètres → Pages de réservation', 'Réglages → Pages'),
      'error',
      [],
      false,
    )
    assert.deepEqual([result.problems, result.warnings], [[], []])
  })
})

describe('the command line', () => {
  const lines = async (root: string, args: string[], d: Deps = deps()) => {
    const out: string[] = []
    const code = await main(root, (l) => out.push(l), args, d)
    return { code, out }
  }

  it('prints the problems and exits 1, or exits 0 when the twins are right', async () => {
    const root = repo()
    twin(root)
    assert.deepEqual(await lines(root, []), { code: 0, out: [] })
    fs.writeFileSync(path.join(root, 'docs/guide/a.md'), `${EN}\nMore.\n`)
    const { code, out } = await lines(root, [])
    assert.equal(code, 1)
    assert.match(out[0] as string, /freshness/)
  })

  it('--stamp writes the hashes of the current English page, accepting every spelling of the page', async () => {
    const root = repo()
    writeTree(root, { 'docs/fr-CA/guide/a.md': `${FM()}${FR}` })
    const { code, out } = await lines(root, ['--stamp', 'docs/fr-CA/guide/a.md'])
    assert.equal(code, 0)
    const hash = hashes(parse(EN)).sourceHash
    assert.deepEqual(out, [`stamped docs/fr-CA/guide/a.md: sourceHash ${hash}`])
    assert.deepEqual((await lines(root, [])).out, [])
    for (const spelling of ['guide/a.md', 'docs/guide/a.md']) assert.equal(pageName(spelling), 'guide/a.md')
    const text = fs.readFileSync(path.join(root, 'docs/fr-CA/guide/a.md'), 'utf8')
    assert.ok(text.startsWith(`---\nsourceHash: "${hash}"\nsections:\n  "guide": "`))
    assert.deepEqual(await lines(root, ['--stamp']), { code: 2, out: ['usage: npm run docs:l10n -- --stamp <page>'] })
    assert.deepEqual(await lines(root, ['--stamp', 'guide/nope.md']), {
      code: 2,
      out: ['no such English page: docs/guide/nope.md'],
    })
    assert.deepEqual(await lines(root, ['--stamp', 'other/x.md']), {
      code: 2,
      out: ['no twin to stamp: docs/fr-CA/other/x.md'],
    })
  })

  it('--status prints each in-scope page with its state, status and word counts', async () => {
    const root = repo()
    twin(root, FR, FM('reviewed'))
    const d = deps({
      scope: scope({
        english: ONLY_OTHER,
        pages: { 'guide/a.md': 1, 'guide/b.md': 2 },
        tiers: { '1': { required: false }, '2': { required: false } },
      }),
    })
    const { code, out } = await lines(root, ['--status'], d)
    assert.equal(code, 0)
    assert.deepEqual(out, [
      'page        tier    state    status  words en  words fr',
      'guide/a.md     1       ok  reviewed        16        17',
      'guide/b.md     2  missing         -         4         -',
    ])
    assert.deepEqual(statusTable([]), ['page  tier  state  status  words en  words fr'])
  })

  it('--labels lists how each quoted label reads', async () => {
    const root = repo({ 'docs/guide/a.md': '# G\n\nPress **Save** or *Other*.\n' })
    const catalog = buildLabelCatalog([{ name: 'ns', en: { s: 'Save' }, fr: { s: 'Enregistrer' } }])
    const { out } = await lines(root, ['--labels', 'guide/a.md'], deps({ catalog }))
    assert.deepEqual(out, ['guide/a.md: matched: Save = Enregistrer (ns:s)', 'guide/a.md: unknown: Other'])
  })
})

describe('the repository', () => {
  it('has no twin problem today; every docs page is in scope.json', async () => {
    const out: string[] = []
    const code = await main(ROOT, (line) => out.push(line), [])
    assert.deepEqual(
      out.filter((line) => !line.startsWith('warning: ')),
      [],
    )
    assert.equal(code, 0)
  })
})
