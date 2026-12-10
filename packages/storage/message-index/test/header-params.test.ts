import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { headerString, latin1String } from '../src/bytes.ts'
import { decodeCharset, decodeStrict, knownCharset } from '../src/charset.ts'
import { decodeWords } from '../src/encoded-word.ts'
import { all, first, last, parseHeader, rawValue } from '../src/header.ts'
import { parseStructured, paramValue, stripComments } from '../src/params.ts'
import { bytes } from './support.ts'

describe('header fields', () => {
  it('unfolds, strips leading whitespace and keeps the raw form', () => {
    const { fields, junk } = parseHeader(bytes('Subject: a  \r\n  b\r\nX-Bad : v\r\nDate:\r\n\r\nignored: x\r\n'))
    assert.equal(junk, false)
    assert.deepEqual(
      fields.map((f) => [f.name, f.value, rawValue(f)]),
      [
        ['Subject', 'a    b', ' a  \r\n  b'],
        ['X-Bad', 'v', ' v'],
        ['Date', '', ''],
      ],
    )
    assert.equal(first(fields, 'subject')?.name, 'Subject')
    assert.equal(last(fields, 'DATE')?.value, '')
    assert.equal(all(fields, 'x-bad').length, 1)
  })

  it('skips lines without a field name', () => {
    for (const h of [
      ' leading continuation\r\nA: b',
      'no colon\r\nA: b',
      ': empty name\r\nA: b',
      'bad name: x\r\nA: b',
    ]) {
      const { fields, junk } = parseHeader(bytes(h))
      assert.equal(junk, true)
      assert.deepEqual(
        fields.map((f) => f.name),
        ['A'],
      )
    }
  })

  it('reads each field as UTF-8 where valid and other octets as Latin-1', () => {
    assert.equal(headerString(Buffer.from('ä ✓', 'utf8')), 'ä ✓')
    assert.equal(headerString(Buffer.from([0xdc, 0x20, 0xc3, 0xa4, 0xe2, 0x9c, 0xc3])), 'Ü äâ\x9cÃ')
    assert.equal(headerString(Buffer.from([0xf0, 0x9f, 0x98, 0x80, 0xed, 0xa0, 0x80])), '😀í\xa0\x80')
    assert.equal(latin1String(Buffer.from([0x9c])), '\x9c')
    const { fields } = parseHeader(Buffer.concat([bytes('A: \xdc\r\nB: '), Buffer.from('Ü\r\n', 'utf8')]))
    assert.deepEqual(
      fields.map((f) => f.value),
      ['Ü', 'Ü'],
    )
  })
})

describe('charsets and encoded words', () => {
  it('decodes known charsets and falls back to UTF-8', () => {
    assert.equal(decodeCharset(Buffer.from([0xe4]), 'ISO-8859-1'), 'ä')
    assert.equal(decodeCharset(Buffer.from('ä', 'utf8'), 'x-unknown'), 'ä')
    assert.equal(knownCharset('us-ascii'), true)
    assert.equal(knownCharset('x-unknown'), false)
    assert.equal(decodeStrict(Buffer.from([0xc3]), 'utf-8'), null)
    assert.equal(decodeStrict(Buffer.from([0x41]), 'ascii'), 'A')
    assert.equal(decodeStrict(Buffer.from('ä', 'utf8'), 'x-unknown'), 'ä')
  })

  it('decodes RFC 2047 words, joining adjacent ones (§6.2)', () => {
    assert.equal(decodeWords('plain'), 'plain')
    // a decoded value stays one line: CR, LF and NUL from a word become spaces
    assert.equal(decodeWords('<=?UTF-8?Q?a=0D=0ABcc:x?=@y>'), '<a  Bcc:x@y>')
    assert.equal(decodeWords('=?UTF-8?B?YQBi?='), 'a b')
    assert.equal(decodeWords('=?utf-8?q?J=C3=B6rg_x?= <a@b>'), 'Jörg x <a@b>')
    assert.equal(decodeWords('=?UTF-8?B?w6TDtsO8?= mixed'), 'äöü mixed')
    assert.equal(decodeWords('=?utf-8?q?=C3?= \r\n =?utf-8?q?=A4?='), 'ä')
    assert.equal(decodeWords('=?utf-8*en?q?a?= =?iso-8859-1?q?=E4?='), 'aä')
    assert.equal(decodeWords('=?utf-8?q?a?= b =?utf-8?q?c=ZZ?='), 'a b c=ZZ')
  })
})

describe('structured MIME values (RFC 2045, 2231)', () => {
  it('reads type, subtype and parameters in wire order', () => {
    assert.deepEqual(parseStructured('TEXT/HTML; Charset="UTF-8"; X="a\\"b"', true), {
      type: 'TEXT',
      subtype: 'HTML',
      params: [
        ['Charset', 'UTF-8'],
        ['X', 'a"b'],
      ],
    })
    assert.deepEqual(parseStructured(' text (c) / plain (d) ; charset = us-ascii (e)', true), {
      type: 'text',
      subtype: 'plain',
      params: [['charset', 'us-ascii']],
    })
    assert.deepEqual(parseStructured('text', true), { type: 'text', subtype: null, params: [] })
    assert.deepEqual(parseStructured(';charset=x', true), { type: '', subtype: null, params: [] })
    assert.deepEqual(parseStructured('inline', false), { type: 'inline', subtype: null, params: [] })
  })

  it('skips a parameter without a value up to the next semicolon, and drops an unterminated quote', () => {
    assert.deepEqual(parseStructured('text/plain; charset; format=flowed; X=y; name="=?u?q?x?="', true).params, [
      ['X', 'y'],
      ['name', '=?u?q?x?='],
    ])
    assert.deepEqual(parseStructured('text/plain; a=1; b', true).params, [['a', '1']])
    assert.deepEqual(parseStructured('text/plain; a="1', true).params, [])
    assert.deepEqual(parseStructured('text/plain; a="1\\', true).params, [])
    assert.deepEqual(parseStructured('a/b; =x; c=d', true).params, [['c', 'd']])
  })

  it('merges RFC 2231 continuations and converts charsets to UTF-8', () => {
    const p = parseStructured(
      "application/x; name*1=def.txt; name*0*=utf-8''%C3%A4bc; title*=iso-8859-1'en'%E4%; plain*0=a; plain*1=b",
      true,
    ).params
    assert.deepEqual(p, [
      ['name', 'äbcdef.txt'],
      ['title', 'ä%'],
      ['plain', 'ab'],
    ])
    assert.equal(paramValue(p, 'NAME'), 'äbcdef.txt')
    assert.equal(paramValue(p, 'missing'), undefined)
    assert.deepEqual(parseStructured("a/b; f*=utf-8''%C3", true).params, [['f', '%C3']])
    assert.deepEqual(parseStructured("a/b; f*=''%41; g*0*=noquote", true).params, [
      ['f', 'A'],
      ['g', 'noquote'],
    ])
  })

  it('strips comments outside quoted strings', () => {
    assert.equal(stripComments('a (b (c) \\) d) e "(kept) \\" x" f'), 'a  e "(kept) \\" x" f')
  })
})
