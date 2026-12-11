import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isHostOrAddress, parseCommand, parseParams, redact, splitPath } from '../src/index.ts'

const ok = (line: string) => {
  const c = parseCommand(line)
  assert.ok(!('error' in c), `${line}: ${JSON.stringify(c)}`)
  return c
}
const bad = (line: string) => {
  const c = parseCommand(line)
  assert.ok('error' in c, line)
  return c
}

describe('parseCommand', () => {
  it('parses HELO/EHLO/LHLO hosts, case-insensitive verbs, extra spaces', () => {
    assert.deepEqual(ok('ehlo  mx.example.com extra'), { verb: 'EHLO', host: 'mx.example.com' })
    assert.deepEqual(ok('HELO [192.0.2.1]'), { verb: 'HELO', host: '[192.0.2.1]' })
    assert.deepEqual(ok('LHLO x'), { verb: 'LHLO', host: 'x' })
    assert.equal(bad('EHLO').code, 501)
    // v3 #3717: the name reaches the Received field, where `)` would close its comment; the server engine refuses it
    for (const verb of ['HELO', 'EHLO', 'LHLO'] as const) {
      assert.deepEqual(ok(`${verb} evil)NOTE-INJECTED(x`), { verb, host: 'evil)NOTE-INJECTED(x', invalid: true })
    }
    assert.deepEqual(ok('HELO bad\rhost'), { verb: 'HELO', host: 'bad\rhost', invalid: true })
  })

  it('parses MAIL and RCPT paths with params', () => {
    assert.deepEqual(ok('MAIL FROM:<a@b.test> SIZE=100 BODY=8BITMIME smtputf8'), {
      verb: 'MAIL',
      from: { raw: 'a@b.test', utf8: false },
      params: { SIZE: '100', BODY: '8BITMIME', SMTPUTF8: true },
    })
    assert.deepEqual(ok('mail from: <>'), { verb: 'MAIL', from: { raw: '', utf8: false }, params: {} })
    assert.deepEqual(ok('MAIL FROM:'), { verb: 'MAIL', from: { raw: '', utf8: false }, params: {} })
    assert.deepEqual(ok('MAIL FROM:user@host.test'), {
      verb: 'MAIL',
      from: { raw: 'user@host.test', utf8: false },
      params: {},
    })
    assert.deepEqual(ok('RCPT TO:<"a b>c"@d.test> NOTIFY=NEVER'), {
      verb: 'RCPT',
      to: { raw: '"a b>c"@d.test', utf8: false },
      params: { NOTIFY: 'NEVER' },
    })
    assert.deepEqual(ok('RCPT TO:<"q\\"x"@d.test>'), {
      verb: 'RCPT',
      to: { raw: '"q\\"x"@d.test', utf8: false },
      params: {},
    })
    assert.deepEqual(ok('RCPT TO:<postmaster>'), { verb: 'RCPT', to: { raw: 'postmaster', utf8: false }, params: {} })
    assert.equal((ok('RCPT TO:<ü@d.test>') as { to: { utf8: boolean } }).to.utf8, true)
  })

  it('refuses malformed paths and params', () => {
    assert.equal(bad('MAIL TO:<a@b>').code, 501)
    assert.equal(bad('RCPT FROM:<a@b>').code, 501)
    assert.equal(bad('MAIL FROM:<a@b').code, 501)
    assert.equal(bad('MAIL FROM:<a<b>').code, 501)
    assert.equal(bad('MAIL FROM:<a@b>x').code, 501)
    assert.equal(bad('MAIL FROM:a<b').code, 501)
    assert.equal(bad('MAIL FROM:<a b@c>').code, 501)
    assert.equal(bad('MAIL FROM:<a\tb@c>').code, 501)
    assert.deepEqual(bad('RCPT TO:<>'), {
      error: true,
      code: 501,
      enhanced: '5.1.3',
      text: 'Recipient address required',
    })
    assert.equal(bad('RCPT TO:').code, 501)
    assert.match(bad('MAIL FROM:<a@b> =bad').text, /parameters/)
    assert.match(bad('MAIL FROM:<a@b> SIZE=1 size=2').text, /Duplicate/)
  })

  it('takes no arguments on DATA, RSET, QUIT, STARTTLS', () => {
    for (const v of ['DATA', 'RSET', 'QUIT', 'STARTTLS']) {
      assert.deepEqual(ok(`${v.toLowerCase()} `), { verb: v })
      assert.equal(bad(`${v} x`).code, 501)
    }
  })

  it('keeps arguments of NOOP, HELP, VRFY, EXPN', () => {
    assert.deepEqual(ok('NOOP hi there'), { verb: 'NOOP', argument: 'hi there' })
    assert.deepEqual(ok('VRFY user'), { verb: 'VRFY', argument: 'user' })
    assert.equal(bad('VRFY').code, 501)
    assert.deepEqual(ok('EXPN list'), { verb: 'EXPN', argument: 'list' })
    assert.deepEqual(ok('HELP'), { verb: 'HELP', argument: '' })
  })

  it('parses AUTH with and without an initial response', () => {
    assert.deepEqual(ok('AUTH plain'), { verb: 'AUTH', mechanism: 'PLAIN', initialResponse: null })
    assert.deepEqual(ok('AUTH PLAIN AGFAYg=='), { verb: 'AUTH', mechanism: 'PLAIN', initialResponse: 'AGFAYg==' })
    assert.deepEqual(ok('AUTH EXTERNAL ='), { verb: 'AUTH', mechanism: 'EXTERNAL', initialResponse: '=' })
    assert.equal(bad('AUTH').code, 501)
    assert.equal(bad('AUTH PLAIN a b').code, 501)
    assert.match(bad('AUTH PLAIN !!!').text, /base64/)
  })

  it('parses BDAT', () => {
    assert.deepEqual(ok('BDAT 100'), { verb: 'BDAT', size: 100, last: false })
    assert.deepEqual(ok('bdat 0 last'), { verb: 'BDAT', size: 0, last: true })
    assert.equal(bad('BDAT x').code, 501)
    assert.equal(bad('BDAT 1 FIRST').code, 501)
  })

  it('passes unknown verbs through, case kept', () => {
    assert.deepEqual(ok('XCLIENT ADDR=1.2.3.4'), { verb: 'UNKNOWN', name: 'XCLIENT', rest: 'ADDR=1.2.3.4' })
    assert.deepEqual(ok('foo'), { verb: 'UNKNOWN', name: 'foo', rest: '' })
    assert.deepEqual(ok(''), { verb: 'UNKNOWN', name: '', rest: '' })
  })

  it('redacts AUTH initial responses only', () => {
    const c = ok('AUTH PLAIN AGFAYg==')
    assert.equal(redact(c, 'AUTH PLAIN AGFAYg=='), 'AUTH PLAIN ****')
    assert.equal(redact(ok('AUTH LOGIN'), 'AUTH LOGIN'), 'AUTH LOGIN')
    assert.equal(redact(ok('NOOP'), 'NOOP'), 'NOOP')
  })

  it('splitPath and parseParams', () => {
    assert.deepEqual(splitPath('<a> X'), { path: 'a', rest: ' X' })
    assert.equal(splitPath('<a'), null)
    assert.deepEqual(parseParams('  A=1  B '), { A: '1', B: true })
  })
})

// v3 #3717: RFC 5321 §4.1.1.1 wants a Domain or an address literal; the common bare forms pass too
describe('isHostOrAddress', () => {
  it('accepts host names, IPs and address literals', () => {
    for (const host of [
      'mail.example.com',
      'mail.example.com.',
      'localhost',
      'DESKTOP-AB12',
      'my_pc.lan',
      'xn--bcher-kva.example',
      '192.0.2.5',
      '2001:db8::1',
      '[192.0.2.5]',
      '[IPv6:2001:db8::1]',
      '[ipv6:2001:db8::1]',
      '[2001:db8::1]',
      '123.example',
      `${'a'.repeat(63)}.example`,
      `${Array(3).fill('a'.repeat(63)).join('.')}.${'a'.repeat(61)}`,
      `${Array(3).fill('a'.repeat(63)).join('.')}.${'a'.repeat(61)}.`,
    ]) {
      assert.equal(isHostOrAddress(host), true, host)
    }
  })

  it('refuses anything else', () => {
    for (const host of [
      '',
      'evil)NOTE-INJECTED(x',
      'mail.example.com([192.0.2.1])(',
      'evil\r\nX-Injected: yes',
      'a\\b',
      'foo@bar',
      '"x"',
      '<x>',
      'a..b',
      '.example.com',
      'bücher.example',
      '[192.0.2.5',
      '[IPv6:192.0.2.5]',
      '[tag:content]',
      '[]',
      `${'a'.repeat(64)}.example`,
      `${Array(3).fill('a'.repeat(63)).join('.')}.${'a'.repeat(62)}`,
      '1.2.3',
      '999.999.999.999',
      '123',
      'host.123',
    ]) {
      assert.equal(isHostOrAddress(host), false, host)
    }
  })
})
