import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  advertise,
  auth,
  createExtensionRegistry,
  decodeXtext,
  decorate,
  deliverBy,
  dsn,
  eightBitMime,
  encodeXtext,
  formatReply,
  limits,
  mailDsn,
  mtPriority,
  parseEnvid,
  parseNotify,
  parseOrcpt,
  parseRet,
  recipientDsn,
  requireTls,
  size,
  smtpUtf8,
  starttls,
} from '../src/index.ts'
import type { SmtpExtension } from '../src/index.ts'
import { plainSession, tlsSession } from './support.ts'

const validate = (ext: SmtpExtension, name: string) =>
  (ext.params ?? []).find((p) => p.name === name)?.validate ?? (() => 'missing rule')

describe('DSN parameters (RFC 3461)', () => {
  it('decodes and encodes xtext', () => {
    assert.equal(decodeXtext('a+2Bb+3D'), 'a+b=')
    assert.equal(decodeXtext('a+zz'), null)
    assert.equal(decodeXtext('a b'), null)
    assert.equal(encodeXtext('a+b= é'), 'a+2Bb+3D+20+E9')
  })

  it('parses NOTIFY, ORCPT, RET, ENVID', () => {
    assert.deepEqual(parseNotify('never'), ['NEVER'])
    assert.deepEqual(parseNotify('SUCCESS,FAILURE'), ['SUCCESS', 'FAILURE'])
    assert.equal(parseNotify('NEVER,SUCCESS'), null)
    assert.equal(parseNotify('SUCCESS,SUCCESS'), null)
    assert.equal(parseNotify(true), null)
    assert.deepEqual(parseOrcpt('RFC822;a+40b'), { type: 'rfc822', address: 'a@b' })
    assert.equal(parseOrcpt('rfc822'), null)
    assert.equal(parseOrcpt(';a'), null)
    assert.equal(parseOrcpt('rf c;a'), null)
    assert.equal(parseOrcpt('rfc822;'), null)
    assert.equal(parseOrcpt(true), null)
    assert.equal(parseRet('hdrs'), 'HDRS')
    assert.equal(parseRet('x'), null)
    assert.equal(parseRet(true), null)
    assert.equal(parseEnvid('abc'), 'abc')
    assert.equal(parseEnvid('x'.repeat(101)), null)
    assert.equal(parseEnvid(true), null)
  })

  it('collects the DSN fields of MAIL and RCPT', () => {
    assert.deepEqual(mailDsn({ RET: 'FULL', ENVID: 'id1' }), { ret: 'FULL', envid: 'id1' })
    assert.deepEqual(mailDsn({}), {})
    assert.deepEqual(recipientDsn({ NOTIFY: 'DELAY', ORCPT: 'rfc822;x@y' }), {
      notify: ['DELAY'],
      orcpt: { type: 'rfc822', address: 'x@y' },
    })
    assert.deepEqual(recipientDsn({}), {})
  })
})

describe('extension registry', () => {
  it('registers, looks up case-insensitively, lists in order', () => {
    const reg = createExtensionRegistry([size(10)])
    reg.register(smtpUtf8)
    assert.equal(reg.get('size')?.name, 'SIZE')
    assert.deepEqual(
      reg.list().map((e) => e.name),
      ['SIZE', 'SMTPUTF8'],
    )
  })

  it('advertises per session state', () => {
    const reg = createExtensionRegistry([
      size(0),
      starttls,
      requireTls,
      auth((s) => (s.tls ? ['PLAIN'] : [])),
      limits({ RCPTMAX: 5, MAILMAX: undefined }),
      deliverBy(0),
    ])
    assert.equal(limits({}).advertise(plainSession), null)
    assert.deepEqual(advertise(reg, plainSession), ['SIZE', 'STARTTLS', 'LIMITS RCPTMAX=5', 'DELIVERBY'])
    const tls = createExtensionRegistry([size(5), starttls, requireTls, auth(() => ['PLAIN']), deliverBy(30)])
    assert.deepEqual(advertise(tls, tlsSession), ['SIZE 5', 'REQUIRETLS', 'AUTH PLAIN', 'DELIVERBY 30'])
  })

  it('validates parameter values', () => {
    assert.equal(validate(size(1), 'SIZE')('12'), null)
    assert.match(validate(size(1), 'SIZE')('x') as string, /SIZE/)
    assert.match(validate(size(1), 'SIZE')(true) as string, /SIZE/)
    assert.equal(validate(eightBitMime, 'BODY')('8bitmime'), null)
    assert.notEqual(validate(eightBitMime, 'BODY')('x'), null)
    assert.notEqual(validate(eightBitMime, 'BODY')(true), null)
    assert.equal(validate(smtpUtf8, 'SMTPUTF8')(true), null)
    assert.notEqual(validate(smtpUtf8, 'SMTPUTF8')('x'), null)
    const a = validate(
      auth(() => []),
      'AUTH',
    )
    assert.equal(a('<>'), null)
    assert.equal(a('user+40host'), null)
    assert.notEqual(a('a b'), null)
    assert.notEqual(a(true), null)
    assert.equal(validate(dsn, 'RET')('FULL'), null)
    assert.notEqual(validate(dsn, 'RET')('x'), null)
    assert.notEqual(validate(dsn, 'ENVID')(true), null)
    assert.notEqual(validate(dsn, 'NOTIFY')('x'), null)
    assert.notEqual(validate(dsn, 'ORCPT')('x'), null)
    assert.equal(validate(deliverBy(1), 'BY')('120;R'), null)
    assert.notEqual(validate(deliverBy(1), 'BY')('x'), null)
    assert.notEqual(validate(deliverBy(1), 'BY')(true), null)
    assert.equal(validate(mtPriority, 'MT-PRIORITY')('-3'), null)
    assert.notEqual(validate(mtPriority, 'MT-PRIORITY')('10'), null)
    assert.notEqual(validate(mtPriority, 'MT-PRIORITY')(true), null)
  })
})

describe('reply formatting', () => {
  it('formats single and multi-line replies, enhanced codes on every line', () => {
    assert.equal(formatReply({ code: 250, lines: ['OK'] }, false), '250 OK\r\n')
    assert.equal(
      formatReply({ code: 250, enhanced: '2.0.0', lines: ['a', 'b'] }, true),
      '250-2.0.0 a\r\n250 2.0.0 b\r\n',
    )
    assert.equal(formatReply({ code: 250, enhanced: '2.0.0', lines: ['a'] }, false), '250 a\r\n')
    assert.equal(formatReply({ code: 334, lines: [] }, true), '334 \r\n')
  })

  it('splits embedded line breaks so reply text cannot inject a reply', () => {
    assert.equal(
      formatReply({ code: 550, lines: ['no\r\n250 ok\nx\ry'] }, false),
      '550-no\r\n550-250 ok\r\n550-x\r\n550 y\r\n',
    )
  })

  it('decorates with the uuid prefix (v3 deny_chars)', () => {
    const reply = { code: 550, lines: ['denied'] }
    assert.equal(decorate(reply, 'ABCDEF-123', 'mx', 0), reply)
    assert.deepEqual(decorate(reply, 'ABCDEF-123', 'mx', 6).lines, ['[ABCDEF@mx] denied'])
    assert.deepEqual(decorate({ code: 550, lines: [] }, 'U', 'mx', 1).lines, ['[U@mx]'])
  })
})
