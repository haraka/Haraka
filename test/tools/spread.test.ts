import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { codeOnly, main, review, scan } from '../../tools/spread/check.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

const ROOT = path.join(import.meta.dirname, '../..')

const SOURCE = [
  'function f(...args: unknown[]) { return g(...args) }',
  'const h = (...rest) => k(...rest)',
  'for (const x of xs) {',
  '  m.set(x.k, [...(m.get(x.k) ?? []), x])',
  '  out[x.k] = [...(out[x.k] ?? []), x]',
  '  acc = { ...acc, [x.k]: x }',
  '  merged = { ...(merged as Obj), ...x.extra }',
  '  rec = { ...rec, n: rec.n + 1 }',
  '  const fresh = { ...defaults, x }',
  '}',
  'acc = [...acc, 1]',
  'const total = items.reduce((acc, i) => ({ ...acc, [i]: 1 }), {})',
  'const t = items.reduce((acc, i) => {',
  '  return [...acc, i]',
  '}, [])',
  'Math.max(...values)',
  'out.push(...items.map((x) => x))',
  'call(...[1, 2])',
  'if (cond(...a)) {}',
  "const s = '...(x) [...a, b]' // f(...y)",
  'const re = /\\(...x\\)/',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
  'const tpl = `f(...${g(...big)})`',
].join('\n')

describe('codeOnly', () => {
  it('blanks comments, strings, template text and regex literals in place', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
    const code = "a('x(y') /* f(...z) */ + /(.)/ + `t${b(1)}t` // c\nd"
    // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
    assert.equal(codeOnly(code), "a('   ')               + /   / + ` ${b(1)} `     \nd")
  })
})

describe('codeOnly edge cases', () => {
  it('handles escapes, regex classes and unterminated comments and templates', () => {
    assert.equal(codeOnly("x('a\\'b') + /[/]\\//g"), "x('    ') + /     /g")
    assert.equal(codeOnly('a /* open'), 'a        ')
    assert.equal(codeOnly('a // end'), 'a       ')
    assert.equal(codeOnly('a `open'), 'a `    ')
    // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
    assert.equal(codeOnly('`a${`b`}c` + `\\``'), '` ${` `} ` + `  `')
  })

  it('reads callees and declarations around a spread', () => {
    const source = [
      'function f(...rest) {}',
      'g<T>(...xs)',
      'h()(...ys)',
      'arr[0](...zs)',
      'while (x) {',
      '  acc = [...acc, x]',
      '}',
      'const n = (a, ...more): number => 1',
      'new Set(...sets)',
      'k(...[...a, b])',
    ].join('\n')
    assert.deepEqual(
      scan(source, 'y.ts').map((h) => [h.line, h.kind]),
      [
        [2, 'spread-call'],
        [3, 'spread-call'],
        [4, 'spread-call'],
        [6, 'copy-in-loop'],
        [9, 'spread-call'],
      ],
    )
  })
})

describe('spread gates', () => {
  it('flags accumulate-by-copy in loops and non-literal spreads into calls', () => {
    const hits = scan(SOURCE, 'x.ts')
    assert.deepEqual(
      hits.map((h) => [h.line, h.kind]),
      [
        [4, 'copy-in-loop'],
        [5, 'copy-in-loop'],
        [6, 'copy-in-loop'],
        [7, 'copy-in-loop'],
        [12, 'copy-in-loop'],
        [14, 'copy-in-loop'],
        [16, 'spread-call'],
        [17, 'spread-call'],
        [19, 'spread-call'],
        [22, 'spread-call'],
      ],
    )
    assert.equal(hits[0]?.text, 'm.set(x.k, [...(m.get(x.k) ?? []), x])')
  })

  it('matches allowed entries by file and line text, and reports stale and unexplained ones', () => {
    const dir = tmpDir('spread')
    writeTree(dir, { 'packages/kernel/a/src/x.ts': 'export const top = (xs: number[]) => Math.max(...xs)\n' })
    const entry = {
      file: 'packages/kernel/a/src/x.ts',
      kind: 'spread-call' as const,
      text: 'export const top = (xs: number[]) => Math.max(...xs)',
      why: 'test',
    }
    const gone = { ...entry, text: 'export const gone = Math.min(...ys)' }
    const lines: string[] = []
    assert.equal(
      main(dir, (l) => lines.push(l), [gone, { ...entry, why: ' ' }]),
      1,
    )
    assert.deepEqual(lines, [
      'stale entry in tools/spread/allowed.json: spread-call packages/kernel/a/src/x.ts export const gone = Math.min(...ys)',
      'no why in tools/spread/allowed.json: spread-call packages/kernel/a/src/x.ts export const top = (xs: number[]) => Math.max(...xs)',
    ])
    lines.length = 0
    assert.equal(
      main(dir, (l) => lines.push(l), []),
      1,
    )
    assert.deepEqual(lines, [
      'spread-call: packages/kernel/a/src/x.ts:1 export const top = (xs: number[]) => Math.max(...xs)',
    ])
    assert.equal(
      main(dir, () => {}, [entry]),
      0,
    )
    assert.deepEqual(review([], [entry]).stale, [entry])
  })

  it('every hit in package sources is listed in tools/spread/allowed.json, and every entry still matches', () => {
    const lines: string[] = []
    const code = main(ROOT, (l) => lines.push(l))
    assert.deepEqual(lines, [])
    assert.equal(code, 0)
  })
})
