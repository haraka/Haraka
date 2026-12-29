import assert from 'node:assert/strict'
import { isAscii } from 'node:buffer'
import { describe, it } from 'node:test'
import { buildDsn } from '../../src/outbound/index.ts'

/** RFC 6533 §4: the report of an undeliverable SMTPUTF8 message. */

const base = {
  reportingMta: 'out.test',
  arrivalAt: Date.UTC(2026, 10, 28, 12, 0, 0),
  now: Date.UTC(2026, 10, 29, 1, 2, 3),
  boundary: 'BOUND',
  messageId: '<id@out.test>',
}
const ascii = Buffer.from('Subject: hi\r\nFrom: <a@src.test>\r\n\r\nthe body\r\n')
const utf8 = Buffer.from('Subject: Grüße\r\nFrom: <jürgen@bücher.example>\r\n\r\nHallo 例え\r\n')
const failed = (address: string, extra = {}) => ({
  address,
  action: 'failed' as const,
  status: '5.1.1' as const,
  ...extra,
})

const dsn = (over: Record<string, unknown>): string =>
  Buffer.from(
    buildDsn({
      ...base,
      to: 'a@src.test',
      ret: 'HDRS',
      original: ascii,
      recipients: [failed('x@example.test')],
      ...over,
    } as never),
  ).toString()

const typeOf = (text: string, part: number): string =>
  text.split('\r\n--BOUND')[part]?.match(/^\r\nContent-Type: ([^\r\n]+)/)?.[1] ?? ''

describe('a report about an ASCII message and recipient keeps the classic format', () => {
  it('uses message/delivery-status and text/rfc822-headers, all ASCII', () => {
    const text = dsn({})
    assert.equal(typeOf(text, 2), 'message/delivery-status')
    assert.equal(typeOf(text, 3), 'text/rfc822-headers')
    assert.ok(isAscii(Buffer.from(text)))
    assert.doesNotMatch(text, /Content-Transfer-Encoding: 8bit/)
  })

  it('uses message/rfc822 for the full message', () => {
    assert.equal(typeOf(dsn({ ret: 'FULL' }), 3), 'message/rfc822')
  })
})

describe('a report about a message with UTF-8 headers', () => {
  it('returns the headers as message/global-headers, 8bit', () => {
    const text = dsn({ original: utf8 })
    assert.equal(typeOf(text, 3), 'message/global-headers')
    assert.match(text, /Content-Type: message\/global-headers\r\nContent-Transfer-Encoding: 8bit\r\n\r\n/)
    assert.match(text, /From: <jürgen@bücher\.example>/)
    assert.doesNotMatch(text, /Hallo/)
  })

  it('returns the full message as message/global, 8bit', () => {
    const text = dsn({ original: utf8, ret: 'FULL' })
    assert.equal(typeOf(text, 3), 'message/global')
    assert.match(text, /Content-Type: message\/global\r\nContent-Transfer-Encoding: 8bit\r\n\r\n/)
    assert.match(text, /Hallo 例え/)
  })

  it('declares 8bit for an 8-bit body behind ASCII headers, without changing the type', () => {
    const body = Buffer.from(
      'Subject: hi\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nGrüße\r\n',
    )
    const text = dsn({ original: body, ret: 'FULL' })
    assert.match(text, /Content-Type: message\/rfc822\r\nContent-Transfer-Encoding: 8bit\r\n\r\n/)
  })
})

describe('a report about a UTF-8 recipient', () => {
  it('is message/global-delivery-status, 8bit, with utf-8 Final-Recipient and Original-Recipient', () => {
    const text = dsn({
      recipients: [
        failed('jörg@xn--bcher-kva.example', {
          orcpt: { type: 'utf-8', address: 'jörg@bücher.example' },
          diagnostic: { code: 554, enhanced: '5.6.7', lines: ['the recipient <jörg@bücher.example> needs SMTPUTF8'] },
        }),
      ],
    })
    assert.equal(typeOf(text, 2), 'message/global-delivery-status')
    assert.match(
      text,
      /Content-Type: message\/global-delivery-status\r\nContent-Transfer-Encoding: 8bit\r\n\r\nReporting-MTA: dns; out\.test\r\n/,
    )
    assert.match(text, /^Original-Recipient: utf-8; jörg@bücher\.example$/m)
    assert.match(text, /^Final-Recipient: utf-8; jörg@xn--bcher-kva\.example$/m)
    assert.match(text, /^Diagnostic-Code: smtp; 554 5\.6\.7 the recipient <jörg@bücher\.example> needs SMTPUTF8$/m)
  })

  it('is global when only the original recipient is UTF-8', () => {
    const text = dsn({
      recipients: [failed('x@example.test', { orcpt: { type: 'utf-8', address: 'jörg@example.test' } })],
    })
    assert.equal(typeOf(text, 2), 'message/global-delivery-status')
  })

  it('keeps an ASCII utf-8 original recipient in the classic report', () => {
    const text = dsn({
      recipients: [failed('x@example.test', { orcpt: { type: 'utf-8', address: 'x@example.test' } })],
    })
    assert.equal(typeOf(text, 2), 'message/delivery-status')
    assert.match(text, /^Original-Recipient: utf-8; x@example\.test$/m)
  })

  it('writes the classic report of a recipient with a UTF-8 remote reply in ASCII', () => {
    const text = dsn({
      recipients: [
        failed('x@example.test', { diagnostic: { code: 550, lines: ['Boîte de bücher.example inconnue'] } }),
      ],
    })
    assert.match(text, /^Diagnostic-Code: smtp; 550 Bo\\x\{EE\}te de xn--bcher-kva\.example inconnue$/m)
    assert.ok(
      isAscii(
        Buffer.from(text.slice(text.indexOf('Reporting-MTA'), text.indexOf('--BOUND', text.indexOf('Reporting-MTA')))),
      ),
    )
  })
})

describe('the report itself', () => {
  it('is addressed to the A-label of an ASCII sender at an internationalized domain', () => {
    const text = dsn({ to: 'a@bücher.example' })
    assert.match(text, /^To: <a@xn--bcher-kva\.example>\r\n/m)
  })

  it('keeps a UTF-8 sender local part', () => {
    assert.match(dsn({ to: 'jürgen@bücher.example' }), /^To: <jürgen@xn--bcher-kva\.example>\r\n/m)
  })
})
