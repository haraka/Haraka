import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseAddresses } from '../src/address.ts'

/** [name, adl, mailbox, host]; expected values are Dovecot 2.4's ENVELOPE for the same header */
const parse = (s: string) => parseAddresses(s).map((a) => [a.name, a.adl, a.mailbox, a.host])
const M = 'MISSING_MAILBOX'
const D = 'MISSING_DOMAIN'

describe('address lists as Dovecot reads them', () => {
  it('reads names, comments, encoded words, routes and broken angle addresses', () => {
    assert.deepEqual(
      parse(
        '"Quoted \\"Name\\"" <a@b>, c@d (Comment Name), =?utf-8?q?J=C3=B6rg?= <e@f>, bare, <@r1,@r2:x@y>, broken <x@',
      ),
      [
        ['Quoted "Name"', null, 'a', 'b'],
        ['Comment Name', null, 'c', 'd'],
        ['=?utf-8?q?J=C3=B6rg?=', null, 'e', 'f'],
        [null, null, 'bare', D],
        [null, '@r1,@r2', 'x', 'y'],
        ['broken', null, 'x', 'SYNTAX_ERROR'],
      ],
    )
  })

  it('reads empty elements, quoted local parts, literals and odd domains', () => {
    assert.deepEqual(parse('"" <a@b>, <c@d>, ,  , e@f'), [
      [null, null, 'a', 'b'],
      [null, null, 'c', 'd'],
      [null, null, M, D],
      [null, null, M, D],
      [null, null, 'e', 'f'],
    ])
    assert.deepEqual(parse('John (x) Doe <a@b>, "a b"@c, a@[1.2.3.4], @b, <>, a@b.c.'), [
      ['John Doe', null, 'a', 'b'],
      [null, null, 'a b', 'c'],
      [null, null, 'a', '[1.2.3.4]'],
      [null, null, M, 'b'],
      [null, null, M, D],
      [null, null, 'a', D],
    ])
    assert.deepEqual(parse('a@b,'), [[null, null, 'a', 'b']])
    assert.deepEqual(parse(',a@b'), [
      [null, null, M, D],
      [null, null, 'a', 'b'],
    ])
  })

  it('reads groups, unterminated groups and stops at nested ones', () => {
    assert.deepEqual(parse('undisclosed-recipients:;'), [
      [null, null, 'undisclosed-recipients', null],
      [null, null, null, null],
    ])
    assert.deepEqual(parse('g: a@b, c@d;, z@w'), [
      [null, null, 'g', null],
      [null, null, 'a', 'b'],
      [null, null, 'c', 'd'],
      [null, null, null, null],
      [null, null, 'z', 'w'],
    ])
    assert.deepEqual(parse('g: a@b'), [
      [null, null, 'g', null],
      [null, null, 'a', 'b'],
      [null, null, null, null],
    ])
    assert.deepEqual(parse('a:b:c@d;'), [
      [null, null, 'a', null],
      [null, null, 'b', D],
      [null, null, null, null],
    ])
    assert.deepEqual(parse('g: , a@b ,;'), [
      [null, null, 'g', null],
      [null, null, 'a', 'b'],
      [null, null, null, null],
    ])
  })

  it('stops at the first syntax error', () => {
    assert.deepEqual(parse('<a@b> trailing, c@d'), [[null, null, 'a', 'b']])
    assert.deepEqual(parse('a b@c, d@e'), [['a b', null, M, D]])
    assert.deepEqual(parse('a . b @ c . d'), [['a. b', null, M, D]])
    assert.deepEqual(parse('x y z'), [['x y z', null, M, D]])
    assert.deepEqual(parse('a@b ]'), [[null, null, 'a', 'b']])
    assert.deepEqual(parse('] a@b'), [['', null, M, D].map((v) => v || null)])
  })

  it('gives up on unterminated quotes, comments, literals and routes', () => {
    assert.deepEqual(parse('a@b, "Quoted \\"N'), [
      [null, null, 'a', 'b'],
      [null, null, M, D],
    ])
    assert.deepEqual(parse('John (midd'), [[null, null, M, D]])
    assert.deepEqual(parse('a@[1'), [[null, null, 'a', D]])
    assert.deepEqual(parse('<@route.example,'), [[null, 'INVALID_ROUTE', M, 'SYNTAX_ERROR']])
    assert.deepEqual(parse('<a@examp'), [[null, null, 'a', 'SYNTAX_ERROR']])
    assert.deepEqual(parse('<a>'), [[null, null, 'a', D]])
  })

  it('names a lone quoted string, and a lone atom by its comment', () => {
    assert.deepEqual(parse('"Quoted \\"Name\\""'), [['Quoted "Name"', null, M, D]])
    assert.deepEqual(parse('""'), [[null, null, M, D]])
    assert.deepEqual(parse('John (middle)'), [['middle', null, 'John', D]])
    assert.deepEqual(parse('a@b (c) (d)'), [['c', null, 'a', 'b']])
    assert.deepEqual(parse('a@b (x\\)y (n))'), [['x)y (n)', null, 'a', 'b']])
    assert.deepEqual(parse(''), [])
    assert.deepEqual(parse('a@ (c) b'), [[null, null, 'a', 'b']])
    assert.deepEqual(parse('a.@b, c@d'), [['a.', null, M, D]])
  })
})
