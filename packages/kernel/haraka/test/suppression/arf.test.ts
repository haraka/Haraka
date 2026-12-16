import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { addrSpec, MAX_HEADER_FIELDS, parseArf, parsePart } from '../../src/suppression/arf.ts'

const fixture = (name: string) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'arf', name), 'utf8')
const TXN = '6F0C2A3E-1B7D-4C55-9A10-2E8B3C4D5E6F.1'

describe('parseArf', () => {
  it('reads a report whose reporter redacted the recipient', () => {
    assert.deepEqual(parseArf(fixture('redacted.eml'), 'mail.sender.example'), {
      feedbackType: 'abuse',
      userAgent: 'ReceiverMail-Feedback/2.0',
      arrivalDate: 'Mon, 07 Dec 2026 10:00:01 +0000',
      reportingMta: 'dns; mta1.mail.receiver.example',
      sourceIp: '198.51.100.25',
      originalMailFrom: 'news@sender.example',
      recipients: [],
      messageId: 'offer-42@sender.example',
      txn: TXN,
      unsubscribe: [],
      returnPath: null,
    })
  })

  it('takes the recipient from the To of a base64 reported message', () => {
    const r = parseArf(fixture('base64-original.eml'), 'MAIL.sender.example')
    assert.deepEqual(
      [r?.recipients, r?.arrivalDate, r?.originalMailFrom, r?.reportingMta],
      [['jane.doe@mail.receiver.example'], 'Mon, 07 Dec 2026 10:00:02 +0000', null, null],
    )
    assert.equal(r?.txn, TXN)
    // another host's Received field is not ours
    assert.equal(parseArf(fixture('base64-original.eml'), 'other.example')?.txn, null)
  })

  it('prefers Original-Rcpt-To and Removal-Recipient, and reads text/rfc822-headers', () => {
    const r = parseArf(fixture('headers-only.eml'))
    assert.equal(r?.feedbackType, 'fraud')
    assert.deepEqual(r?.recipients, ['jane.doe@mail.receiver.example', 'joe@mail.receiver.example'])
    assert.equal(r?.originalMailFrom, '')
    assert.equal(r?.messageId, 'offer-42@sender.example')
    assert.equal(r?.txn, TXN)
  })

  it('finds a report forwarded inside another message', () => {
    const r = parseArf(fixture('forwarded.eml'))
    assert.equal(r?.feedbackType, 'virus')
    assert.equal(r?.recipients.length, 2)
  })

  it('returns null for what is not a feedback report', () => {
    assert.equal(parseArf(fixture('not-arf.eml')), null)
    assert.equal(parseArf('Subject: hi\r\n\r\nhello\r\n'), null)
    assert.equal(parseArf('Subject: hi'), null)
    const noFields =
      'Content-Type: multipart/report; report-type=feedback-report; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--\r\n'
    assert.equal(parseArf(noFields), null)
    const noType = noFields.replace('text/plain\r\n\r\nx', 'message/feedback-report\r\n\r\nVersion: 1')
    assert.equal(parseArf(noType), null)
    const multipartNoReport =
      'Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--\r\n'
    assert.equal(parseArf(multipartNoReport), null)
  })

  it('stops at its nesting bound', () => {
    let msg = fixture('headers-only.eml')
    for (let i = 0; i < 6; i++) msg = `Content-Type: message/rfc822\r\n\r\n${msg}`
    assert.equal(parseArf(msg), null)
  })

  it('reads a quoted-printable fields part and a To naming several or no addresses', () => {
    const report = (to: string) =>
      [
        'Content-Type: multipart/report; report-type=feedback-report; boundary=b',
        '',
        '--b',
        'Content-Type: message/feedback-report',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        'Feedback-Type: abu=',
        'se',
        'User-Agent: a=3Db',
        '',
        '--b',
        'Content-Type: text/rfc822-headers',
        '',
        `To: ${to}`,
        'Message-ID: <>',
        '--b--',
        '',
      ].join('\r\n')
    const one = parseArf(report('"Doe, Jane" <jane@x.example> (home)'))
    assert.deepEqual(
      [one?.feedbackType, one?.userAgent, one?.recipients, one?.messageId],
      ['abuse', 'a=b', ['jane@x.example'], null],
    )
    assert.deepEqual(parseArf(report('a@x.example, b@x.example'))?.recipients, [])
    const escaped = parseArf(report('"Doe, \\"J\\"" <Jane@x.example> (home \\) a@y.example)'))
    assert.deepEqual(escaped?.recipients, ['jane@x.example'])
    assert.deepEqual(parseArf(report('<jane@x.example'))?.recipients, [])
    assert.deepEqual(parseArf(report('<jane@x.example> "unterminated\\'))?.recipients, ['jane@x.example'])
    assert.deepEqual(parseArf(report('undisclosed-recipients:;'))?.recipients, [])
  })

  it('reads a report without the reported message', () => {
    const r = parseArf(
      [
        'Content-Type: multipart/report; report-type=feedback-report; boundary=b',
        '',
        '--b',
        'Content-Type: message/feedback-report',
        '',
        'Feedback-Type: opt-out',
        'Original-Mail-From: not an address',
        '--b--',
        '',
      ].join('\r\n'),
    )
    assert.deepEqual(r, {
      feedbackType: 'opt-out',
      userAgent: null,
      arrivalDate: null,
      reportingMta: null,
      sourceIp: null,
      originalMailFrom: null,
      recipients: [],
      messageId: null,
      txn: null,
      unsubscribe: [],
      returnPath: null,
    })
  })

  it("reads the reported message's List-Unsubscribe URIs", () => {
    const msg = fixture('headers-only.eml').replace(
      'Message-ID: <offer-42@sender.example>\r\n',
      'Message-ID: <offer-42@sender.example>\r\nList-Unsubscribe: <https://mx.sender.example/unsubscribe/t1> (one click),\r\n' +
        ' <mailto:u@sender.example?subject=x>, not-bracketed\r\n' +
        `List-Unsubscribe: ${Array.from({ length: 12 }, (_, i) => `<https://u.example/${i}>`).join(', ')}\r\n`,
    )
    const uris = parseArf(msg)?.unsubscribe
    assert.deepEqual(uris?.slice(0, 3), [
      'https://mx.sender.example/unsubscribe/t1',
      'mailto:u@sender.example?subject=x',
      'https://u.example/0',
    ])
    assert.equal(uris?.length, 10)
  })

  it("reads the reported message's Return-Path", () => {
    const withReturnPath = (value: string) =>
      parseArf(
        fixture('headers-only.eml').replace(
          'Message-ID: <offer-42@sender.example>\r\n',
          `Return-Path: ${value}\r\nMessage-ID: <offer-42@sender.example>\r\n`,
        ),
      )?.returnPath
    assert.equal(withReturnPath('<team+bounces-0a1b@sender.example>'), 'team+bounces-0a1b@sender.example')
    assert.equal(withReturnPath('<>'), null)
  })

  it('finds no recipient in a reported header without To', () => {
    const msg = fixture('headers-only.eml')
      .replace(/^Original-Rcpt-To:.*\r\n/gm, '')
      .replace(/^Removal-Recipient:.*\r\n/gm, '')
      .replace(/^To: Jane.*\r\n/m, '')
    assert.deepEqual(parseArf(msg)?.recipients, [])
  })
})

describe('parsePart', () => {
  it('reads at most MAX_HEADER_FIELDS fields of a header', () => {
    const fields = Array.from({ length: MAX_HEADER_FIELDS + 5 }, (_, i) => `Original-Rcpt-To: r${i}@x.example`)
    const part = parsePart(`${fields.join('\r\n')}\r\n\r\nbody`)
    const kept = part.headers.get('original-rcpt-to')
    assert.equal(kept?.length, MAX_HEADER_FIELDS)
    assert.equal(kept?.at(-1), `r${MAX_HEADER_FIELDS - 1}@x.example`)
    assert.equal(part.body, 'body')
  })
})

describe('addrSpec', () => {
  it('reads the address forms of the report fields', () => {
    assert.equal(addrSpec('<a@x.example>'), 'a@x.example')
    assert.equal(addrSpec('rfc822; a@x.example'), 'a@x.example')
    assert.equal(addrSpec('Jane <a@x.example>'), 'a@x.example')
    assert.equal(addrSpec('not an address'), null)
    assert.equal(addrSpec('<a@x.example'), null)
    assert.equal(addrSpec('a@b@x.example'), null)
  })
})
