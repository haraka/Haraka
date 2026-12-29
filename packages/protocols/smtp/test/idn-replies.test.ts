import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { asciiReply, asciiText, decodeUtf8Address, encodeOrcpt, parseCommand, parseOrcpt } from '../src/index.ts'
import { Harness, r, type Responder } from './support.ts'

const utf8 = (text: string) => Buffer.from(text, 'utf8')

/** Answers every command with `reply(c)`; a data end with 250. */
const answering =
  (reply: (verb: string, raw: string) => ReturnType<typeof r>): Responder =>
  (ev) => {
    if (ev.type === 'data' && ev.last) return { type: 'reply', reply: r(250, 'queued', '2.0.0') }
    if (ev.type !== 'command') return null
    const c = ev.command
    switch (c.verb) {
      case 'EHLO':
        return { type: 'reply', reply: r(250, ['test.local', 'SMTPUTF8', '8BITMIME', 'DSN']) }
      case 'MAIL':
        return { type: 'reply', reply: reply('MAIL', c.from.raw) }
      case 'RCPT':
        return { type: 'reply', reply: reply('RCPT', c.to.raw) }
      case 'VRFY':
        return { type: 'reply', reply: reply('VRFY', c.argument) }
      case 'DATA':
        return { type: 'reply', reply: r(354, 'go') }
      default:
        return null
    }
  }

const session = (reply: Parameters<typeof answering>[0]) => {
  const h = new Harness({}, answering(reply))
  h.push('EHLO client.test\r\n')
  return h.clear()
}

describe('RFC 6531 §3.7.4: replies are ASCII', () => {
  it('writes a domain as its A-label and another non-ASCII character as \\x{HEX}', () => {
    assert.equal(asciiText('<jörg@bücher.example> and 例'), '<j\\x{F6}rg@xn--bcher-kva.example> and \\x{4F8B}')
    assert.equal(asciiText('domain bücher.example: bad'), 'domain xn--bcher-kva.example: bad')
    assert.equal(asciiText('plain'), 'plain')
  })

  it('writes every line of a reply in ASCII', () => {
    assert.deepEqual(asciiReply(r(250, ['a@bücher.example', 'ok'])).lines, ['a@xn--bcher-kva.example', 'ok'])
  })

  it('leaves an astral character as one escape', () => {
    assert.equal(asciiText('x@😀.example'), 'x@xn--e28h.example')
    assert.equal(asciiText('a😀b'), 'a\\x{1F600}b')
  })

  it('answers MAIL and RCPT with an address in ASCII', () => {
    const h = session((_, raw) => r(250, `<${raw}> OK`, '2.1.0'))
    h.push(utf8('MAIL FROM:<jürgen@bücher.example> SMTPUTF8\r\n'), utf8('RCPT TO:<jörg@bücher.example>\r\n'))
    assert.equal(
      h.out,
      '250 2.1.0 <j\\x{FC}rgen@xn--bcher-kva.example> OK\r\n250 2.1.0 <j\\x{F6}rg@xn--bcher-kva.example> OK\r\n',
    )
  })

  it('keeps UTF-8 in a 251 or 551 after MAIL with SMTPUTF8, and only there', () => {
    const h = session((verb, raw) => (verb === 'RCPT' ? r(251, `<${raw}> forwarded`, '2.1.5') : r(250, 'OK', '2.1.0')))
    h.push(utf8('MAIL FROM:<a@b.example> SMTPUTF8\r\n'), utf8('RCPT TO:<jörg@bücher.example>\r\n'))
    assert.equal(h.out, '250 2.1.0 OK\r\n251 2.1.5 <jörg@bücher.example> forwarded\r\n')
    const plain = session((verb, raw) =>
      verb === 'RCPT' ? r(251, `<${raw}> forwarded`, '2.1.5') : r(250, 'OK', '2.1.0'),
    )
    plain.push('MAIL FROM:<a@b.example>\r\n', 'RCPT TO:<c@xn--bcher-kva.example>\r\n')
    assert.equal(plain.out, '250 2.1.0 OK\r\n251 2.1.5 <c@xn--bcher-kva.example> forwarded\r\n')
    const other = session((verb, raw) => (verb === 'RCPT' ? r(250, `<${raw}> ok`, '2.1.5') : r(250, 'OK', '2.1.0')))
    other.push(utf8('MAIL FROM:<a@b.example> SMTPUTF8\r\n'), utf8('RCPT TO:<jörg@bücher.example>\r\n'))
    assert.equal(other.out, '250 2.1.0 OK\r\n250 2.1.5 <j\\x{F6}rg@xn--bcher-kva.example> ok\r\n')
  })

  it('refuses a UTF-8 MAIL without SMTPUTF8 with 550 5.6.7 and a UTF-8 RCPT with 553 5.6.7', () => {
    const h = session(() => r(250, 'OK', '2.1.0'))
    h.push(utf8('MAIL FROM:<jürgen@bücher.example>\r\n'))
    assert.match(h.out, /^550 5\.6\.7 /)
    h.clear().push(utf8('MAIL FROM:<a@b.example> SMTPUTF8\r\n'), utf8('RCPT TO:<jörg@b.example>\r\n'))
    assert.match(h.out, /^250 .*\r\n250 /)
    const no = session(() => r(250, 'OK', '2.1.0'))
    no.push('MAIL FROM:<a@b.example>\r\n', utf8('RCPT TO:<jörg@b.example>\r\n'))
    assert.match(no.out, /\r\n553 5\.6\.7 /)
  })
})

describe('RFC 6531 §3.7.4.2: VRFY and EXPN with SMTPUTF8', () => {
  it('parses the SMTPUTF8 parameter of VRFY and EXPN', () => {
    assert.deepEqual(parseCommand('VRFY jörg SMTPUTF8'), { verb: 'VRFY', argument: 'jörg', smtputf8: true })
    assert.deepEqual(parseCommand('EXPN list smtputf8'), { verb: 'EXPN', argument: 'list', smtputf8: true })
    assert.deepEqual(parseCommand('VRFY SMTPUTF8'), { verb: 'VRFY', argument: 'SMTPUTF8' })
    assert.deepEqual(parseCommand('VRFY jörg'), { verb: 'VRFY', argument: 'jörg' })
  })

  const vrfy = r(250, 'Jörg <jörg@bücher.example>', '2.1.5')

  it('sends a UTF-8 answer only to a client that sent the parameter', () => {
    const h = session(() => vrfy)
    h.push(utf8('VRFY jörg SMTPUTF8\r\n'))
    assert.equal(h.out, '250 2.1.5 Jörg <jörg@bücher.example>\r\n')
  })

  it('turns a UTF-8 answer for a client without the parameter into 252 5.6.8 in ASCII', () => {
    const h = session(() => vrfy)
    h.push(utf8('VRFY jörg\r\n'))
    assert.match(h.out, /^252 5\.6\.8 [\x20-\x7e]+\r\n$/)
  })
})

describe('RFC 6533 §3: the utf-8 address type in ORCPT', () => {
  it('reads UTF-8 characters and \\x{HEX} escapes alike', () => {
    assert.deepEqual(parseOrcpt('utf-8;jörg@bücher.example'), { type: 'utf-8', address: 'jörg@bücher.example' })
    assert.deepEqual(parseOrcpt('UTF-8;j\\x{F6}rg@b\\x{FC}cher.example'), {
      type: 'utf-8',
      address: 'jörg@bücher.example',
    })
    assert.deepEqual(parseOrcpt('utf-8;a\\x{20}b\\x{2B}c\\x{3D}d\\x{5C}e@x.example'), {
      type: 'utf-8',
      address: 'a b+c=d\\e@x.example',
    })
  })

  it('refuses a raw space, plus, equals sign, backslash and a bad code point', () => {
    for (const bad of [
      'utf-8;a b@x.example',
      'utf-8;a+2Bb@x.example',
      'utf-8;a=b@x.example',
      'utf-8;a\\b@x.example',
      'utf-8;\\x{D800}@x.example',
      'utf-8;\\x{110000}@x.example',
      'utf-8;',
    ])
      assert.equal(parseOrcpt(bad), null, bad)
    assert.equal(decodeUtf8Address('a\\x{1}b'), null)
  })

  it('still reads other address types as xtext', () => {
    assert.deepEqual(parseOrcpt('rfc822;a+2Bb@x.example'), { type: 'rfc822', address: 'a+b@x.example' })
    assert.equal(parseOrcpt('rfc822;jörg@x.example'), null)
  })

  it('writes UTF-8 characters as they are for a peer that takes them and as \\x{HEX} otherwise', () => {
    const orcpt = { type: 'utf-8', address: 'jörg smith+tag@bücher.example' }
    assert.equal(encodeOrcpt(orcpt, true), 'utf-8;jörg\\x{20}smith\\x{2B}tag@bücher.example')
    assert.equal(encodeOrcpt(orcpt, false), 'utf-8;j\\x{F6}rg\\x{20}smith\\x{2B}tag@b\\x{FC}cher.example')
    assert.equal(encodeOrcpt({ type: 'rfc822', address: 'a+b@x.example' }, false), 'rfc822;a+2Bb@x.example')
  })

  it('accepts a UTF-8 ORCPT on RCPT while the server offers SMTPUTF8 and DSN', () => {
    const h = session(() => r(250, 'OK', '2.1.5'))
    h.push(
      utf8('MAIL FROM:<a@b.example> SMTPUTF8\r\n'),
      utf8('RCPT TO:<jörg@b.example> ORCPT=utf-8;jörg@b.example\r\n'),
    )
    assert.match(h.out, /^250 .*\r\n250 /)
  })
})
