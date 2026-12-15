import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { Generator, extractRules, grammar, parseNode, prng, uncomment } from '../../tools/imap-corpus/abnf.ts'
import { exampleLines, harvest, loadRfc, main, openParens, stripComment } from '../../tools/imap-corpus/harvest.ts'
import { tmpDir } from '../support/tmp.ts'

const RFC = [
  'RFC 9999                    Test                    November 2026',
  '   Example: C: a1 LOGIN {11}',
  '            S: + Ready',
  '            C: FRED FOOBAR {7}',
  '            S: + Ready',
  '            C: fat man',
  '            S: a1 OK done',
  '',
  '   C: a2 APPEND x {9}',
  '   S: + go',
  '   C: line one',
  '   C:  (\\Seen) {3}',
  '   C: abc',
  '   C: a3 SEARCH (OR',
  '      SEEN DRAFT) //a comment',
  '   C: a4 FETCH 1,',
  '        2 (FLAGS',
  '        )',
  '   C: a5 X "// not a comment" \\',
  '      folded',
  '   C:',
  '   S: * 1 FETCH (BODY[] {5}',
  '   S: hello)',
  '   C: a6 SETMETADATA INBOX (/c {33}',
  '   S: + ready',
  '   My new comment',
  '   two lines.',
  '   )',
  'Crispin                     Standards Track                     [Page 3]',
].join('\n')

describe('RFC example harvester', () => {
  test('example lines: prefixes, wraps, folds, comments, page furniture', () => {
    const lines = exampleLines(RFC).map((l) => `${l.side}:${l.text}`)
    assert.ok(lines.includes('C:a3 SEARCH (OR SEEN DRAFT)'), lines.join('\n'))
    assert.ok(lines.includes('C:a4 FETCH 1,2 (FLAGS)'))
    assert.ok(lines.includes('C:a5 X "// not a comment" folded'))
    assert.ok(lines.includes('C:My new comment'))
    assert.ok(!lines.some((l) => l.includes('Page 3')))
  })

  test('entries: literals with real sizes, inline continuations, wrapped commands', () => {
    const entries = harvest(9999, RFC)
    const text = (id: number) => entries.find((e) => e.id === `rfc9999:${id}`)
    assert.deepEqual(text(2), {
      id: 'rfc9999:2',
      rfc: 9999,
      side: 'C',
      text: 'a1 LOGIN {11}\r\nFRED FOOBAR {7}\r\nfat man',
    })
    assert.deepEqual(text(9), {
      id: 'rfc9999:9',
      rfc: 9999,
      side: 'C',
      text: 'a2 APPEND x {10}\r\nline one\r\n (\\Seen) {3}\r\nabc',
      fixedLiterals: [[9, 10]],
    })
    assert.equal(text(14)?.text, 'a3 SEARCH (OR SEEN DRAFT)')
    assert.equal(text(22)?.text, '* 1 FETCH (BODY[] {5}\r\nhello)')
    // the printed size is nearer to taking the `)` line too; RFC sizes are guesses
    assert.equal(text(24)?.text, 'a6 SETMETADATA INBOX (/c {31}\r\nMy new comment\r\ntwo lines.\r\n)\r\n')
    assert.ok(!entries.some((e) => e.text === ''))
  })

  test('helpers', () => {
    assert.equal(openParens('a ("(" [x'), 2)
    assert.equal(openParens('"\\"" )'), -1)
    assert.equal(stripComment('a "x // y" //c'), 'a "x // y"')
    assert.equal(stripComment('a\\"//b'), 'a\\"//b')
  })

  test('RFC texts are cached, and main writes the corpus', async () => {
    const dir = tmpDir('imap-corpus')
    let fetched = 0
    const get = async (url: string) => {
      fetched++
      assert.match(url, /rfc-editor\.org\/rfc\/rfc\d+\.txt$/)
      return RFC
    }
    assert.equal(await loadRfc(1, dir, get), RFC)
    assert.equal(await loadRfc(1, dir, get), RFC)
    assert.equal(fetched, 1)
    const out = path.join(dir, 'corpus.json')
    assert.equal(await main(['--cache', dir, '--out', out], get), 0)
    assert.ok(JSON.parse(fs.readFileSync(out, 'utf8')).length > 100)
    await assert.rejects(
      loadRfc(2, path.join(dir, 'x'), async () => Promise.reject(new Error('offline'))),
      /offline/,
    )
  })

  test('the default fetcher reports HTTP errors', async () => {
    const real = globalThis.fetch
    globalThis.fetch = (async () => new Response('nope', { status: 404 })) as typeof fetch
    try {
      await assert.rejects(loadRfc(3, tmpDir('imap-corpus')), /HTTP 404/)
      globalThis.fetch = (async () => new Response(RFC)) as typeof fetch
      assert.equal(await loadRfc(4, tmpDir('imap-corpus')), RFC)
    } finally {
      globalThis.fetch = real
    }
  })
})

describe('ABNF', () => {
  test('rules: definitions, continuations, incremental alternatives, comments', () => {
    const text = [
      '   a = "x" / b ; first',
      '       / %x30-39',
      '',
      '   b = 2*3c',
      '   c = %d65.66 ; AB',
      '   a =/ <prose>',
    ].join('\n')
    const rules = extractRules(text)
    assert.deepEqual(
      rules.map((r) => [r.name, r.incremental, r.body]),
      [
        ['a', false, '"x" / b / %x30-39'],
        ['b', false, '2*3c'],
        ['c', false, '%d65.66'],
        ['a', true, '<prose>'],
      ],
    )
    assert.equal(uncomment('x = "a;b" <c;d> ; e'), 'x = "a;b" <c;d>')
    const { rules: g, errors } = grammar([text, '   d = ( x', '   e = 1*'])
    assert.deepEqual(
      errors.map((e) => e.split(':')[0]),
      ['d', 'e'],
    )
    assert.equal(g.get('a')?.k, 'alt')
  })

  test('node syntax', () => {
    assert.deepEqual(parseNode('*2DIGIT'), { k: 'rep', min: 0, max: 2, of: { k: 'rule', name: 'digit' } })
    assert.deepEqual(parseNode('3x'), { k: 'rep', min: 3, max: 3, of: { k: 'rule', name: 'x' } })
    assert.deepEqual(parseNode('2*x'), {
      k: 'rep',
      min: 2,
      max: Number.POSITIVE_INFINITY,
      of: { k: 'rule', name: 'x' },
    })
    assert.deepEqual(parseNode('[a]'), { k: 'rep', min: 0, max: 1, of: { k: 'rule', name: 'a' } })
    assert.deepEqual(parseNode('%b101'), { k: 'range', lo: 5, hi: 5 })
    for (const bad of ['(a', '[a', '%q1', '!', 'a )', '/', 'a "b', 'a <b'])
      assert.throws(() => parseNode(bad), Error, bad)
  })

  test('the generator follows the grammar and bottoms out past maxDepth', () => {
    const { rules } = grammar(['   s = "(" s ")" / "x" / t', '   t = 1*2%x61-62 [u]', '   u = <prose>', '   v = w'])
    const g = new Generator(rules, prng(1), { u: () => '!' }, 3)
    for (let i = 0; i < 50; i++) assert.match(g.rule('s'), /^\(*(x|[ab]{1,2}!?)\)*$/i)
    assert.throws(() => g.rule('v'), /undefined rule w/)
    const raw = new Generator(grammar(['   p = <any char>']).rules, prng(2))
    assert.throws(() => raw.rule('p'), /needs an override/)
    const r = prng(5)
    const xs = Array.from({ length: 200 }, () => r.int(1, 3))
    assert.deepEqual([...new Set(xs)].sort(), [1, 2, 3])
  })
})
