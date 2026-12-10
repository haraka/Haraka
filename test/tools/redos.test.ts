import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { findSuperLinear, main, review, SOURCES } from '../../tools/redos/check.ts'
import { fileRegexLiterals, regexLiterals } from '../../tools/redos/extract.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

const ROOT = path.join(import.meta.dirname, '../..')

describe('regexLiterals', () => {
  it('finds literals and skips comments, strings, templates and division', () => {
    const code = [
      '#!/usr/bin/env node',
      'const a = \'x/y/\' + "/z/" // /comment/',
      '/* /block/ */ const b = /one\\/[/]/gi',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
      'const c = `t/${ {k: /two/}.k }/${`in${/three/}`}/` ',
      'const d = a / b / c',
      'const e = x.y / 2 + (z) / 3',
      'if (ok) return /four/.test(s)',
      'const f = typeof /five/',
      "const g = new RegExp('six\\\\d+$', 'i')",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
      'const h = new RegExp(`<${name}>seven${{ a: 1 }.a}`)',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
      'const j = new RegExp(`${`nested`}`)',
    ].join('\n')
    assert.deepEqual(
      regexLiterals(code, 'f.ts').map((l) => [l.line, l.source, l.flags]),
      [
        [3, 'one\\/[/]', 'gi'],
        [4, 'two', ''],
        [4, 'three', ''],
        [7, 'four', ''],
        [8, 'five', ''],
        [9, 'six\\d+$', ''],
        [10, '<x>sevenx', ''],
      ],
    )
  })

  it('reads every literal in package sources as a valid regular expression', () => {
    for (const f of fs.globSync(SOURCES, { cwd: ROOT }))
      for (const l of fileRegexLiterals(path.join(ROOT, f))) new RegExp(l.source, l.flags)
  })
})

describe('super-linear regex gate', () => {
  it('flags a quadratic literal, passes its linear rewrite, and reports stale reviews', async () => {
    const dir = tmpDir('redos')
    writeTree(dir, {
      'packages/kernel/a/src/x.ts': "export const trim = (s: string) => s.replace(/[ \\t]+$/, '')\n",
      'packages/kernel/a/src/y.ts': "export const trim = (s: string) => s.replace(/(?<![ \\t])[ \\t]+$/, '')\n",
    })
    const found = await findSuperLinear([
      path.join(dir, 'packages/kernel/a/src/x.ts'),
      path.join(dir, 'packages/kernel/a/src/y.ts'),
    ])
    assert.deepEqual(
      found.map((f) => [path.basename(f.literal.file), f.status, f.complexity]),
      [['x.ts', 'vulnerable', 'polynomial']],
    )
    const accepted = [{ file: 'packages/kernel/a/src/x.ts', source: '[ \\t]+$', flags: '', why: 'test' }]
    const gone = { file: 'packages/kernel/a/src/gone.ts', source: 'a+$', flags: '', why: 'test' }
    const rel = found.map((f) => ({ ...f, literal: { ...f.literal, file: path.relative(dir, f.literal.file) } }))
    assert.deepEqual(review(rel, accepted), { unreviewed: [], stale: [] })
    assert.deepEqual(review(rel, [gone]).stale, [gone])

    const lines: string[] = []
    assert.equal(await main(dir, (l) => lines.push(l), [gone]), 1)
    assert.match(
      lines[0] as string,
      /^super-linear: packages\/kernel\/a\/src\/x\.ts:1 \/\[ \\t\]\+\$\/ vulnerable \(polynomial\) attack: /,
    )
    assert.equal(lines[1], 'stale review in tools/redos/accepted.json: packages/kernel/a/src/gone.ts /a+$/')
    assert.equal(await main(dir, () => {}, accepted), 0)
  })

  it('every regex literal in package sources is linear or reviewed in tools/redos/accepted.json', async () => {
    const lines: string[] = []
    const code = await main(ROOT, (l) => lines.push(l))
    assert.deepEqual(lines, [])
    assert.equal(code, 0)
  })
})
