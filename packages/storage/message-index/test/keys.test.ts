import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { asciiCasemap, casemap } from '../src/collation.ts'
import { parseDate } from '../src/date.ts'
import { EMPTY_ENVELOPE, envelope } from '../src/envelope.ts'
import { parseHeader } from '../src/header.ts'
import { messageIds, sortKeys, threadKeys } from '../src/keys.ts'
import { baseSubject } from '../src/subject.ts'
import { bytes } from './support.ts'

const env = (h: string) => envelope(parseHeader(bytes(h)).fields)

describe('ENVELOPE', () => {
  it('collapses subject whitespace, keeps the last single field and joins address fields', () => {
    const e = env(
      'Subject: first\r\nSubject: a   b\t c  \r\nFrom: a@b\r\nFrom: c@d\r\nDate:   x\r\n\tb\r\nIn-Reply-To: \r\n  <x@y>\r\n',
    )
    assert.equal(e.subject, 'a b c')
    assert.equal(e.date, 'x\tb')
    assert.equal(e.inReplyTo, '  <x@y>')
    assert.equal(e.from?.length, 2)
    assert.equal(e.sender, e.from)
    assert.equal(e.replyTo, e.from)
    assert.equal(e.messageId, null)
  })

  it('treats an empty Sender or Reply-To as absent (RFC 9051 §7.5.2)', () => {
    const e = env(
      'From: a@b\r\nSender: \r\nReply-To: r@s\r\nTo: t@u\r\nCc: c@d\r\nBcc: e@f\r\nMessage-ID: <m@x>\r\nSubject:\r\n',
    )
    assert.equal(e.sender, e.from)
    assert.equal(e.replyTo?.[0]?.mailbox, 'r')
    assert.deepEqual(
      [e.to?.[0]?.mailbox, e.cc?.[0]?.mailbox, e.bcc?.[0]?.mailbox, e.messageId, e.subject],
      ['t', 'c', 'e', '<m@x>', ''],
    )
    assert.deepEqual(env(''), EMPTY_ENVELOPE)
  })
})

describe('collation (RFC 5051)', () => {
  it('titlecases and decomposes', () => {
    // simple mappings only: ß and ﬁ have none, so they stay and NFKD then spells ﬁ as fi
    assert.equal(casemap('Straße ǆ ﬁ é'), 'STRAßE Dz\u030c fi E\u0301')
    assert.equal(casemap('ǅǈǋǲǄǇǊǱǆǉǌǳ'), 'ǅǈǋǲǅǈǋǲǅǈǋǲ'.normalize('NFKD'))
    assert.equal(asciiCasemap('aBc ä'), 'ABC ä')
  })
})

describe('base subject (RFC 5256 §2.1)', () => {
  it('removes reply and forward markers, list blobs and trailers', () => {
    assert.deepEqual(baseSubject('Re: [list] Fwd: hello (fwd)'), { subject: 'hello', isReply: true })
    assert.deepEqual(baseSubject('[fwd: Re: inner]'), { subject: 'inner', isReply: true })
    assert.deepEqual(baseSubject('  spaced\t\tout  '), { subject: 'spaced out', isReply: false })
    assert.deepEqual(baseSubject('[blob only]'), { subject: '[blob only]', isReply: false })
    assert.deepEqual(baseSubject('[a] [b] text'), { subject: 'text', isReply: false })
    assert.deepEqual(baseSubject('RE [x]: =?utf-8?q?=C3=A4?=\r\n x'), { subject: 'ä x', isReply: true })
    assert.deepEqual(baseSubject(''), { subject: '', isReply: false })
  })

  it('strips a run of leading blobs in linear time', () => {
    const run = (n: number) => '[a] '.repeat(n)
    assert.deepEqual(baseSubject(`${run(3)}x`), { subject: 'x', isReply: false })
    assert.deepEqual(baseSubject(`${run(3)}[last]`), { subject: '[last]', isReply: false })
    assert.deepEqual(baseSubject(`${run(3)}Re: [b] x`), { subject: 'x', isReply: true })
    // the fastest of three runs: a GC pause or a busy CI machine slows one run, a quadratic scan slows them all
    const timeFor = (s: string) => {
      let best = Infinity
      for (let i = 0; i < 3; i++) {
        const started = process.hrtime.bigint()
        baseSubject(s)
        best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6)
      }
      return best
    }
    // big enough that the small run is not lost in timer noise; 8x the input is 8-20x the time, quadratic was 64x
    const small = timeFor(`${run(20_000)}x`)
    const large = timeFor(`${run(160_000)}x`)
    assert.ok(large < small * 40, `1x=${small.toFixed(1)}ms 8x=${large.toFixed(1)}ms`)
  })
})

describe('dates (RFC 5322 §3.3, §4.3)', () => {
  it('reads current and obsolete forms', () => {
    const t = Date.UTC(2007, 1, 14, 23, 2, 3)
    assert.equal(parseDate('Thu, 15 Feb 2007 01:02:03 +0200'), t)
    assert.equal(parseDate('15 Feb 07 01:02:03 +0200 (comment)'), t)
    assert.equal(parseDate('  1 Jan 24 00:00 EST  '), Date.UTC(2024, 0, 1, 5))
    assert.equal(parseDate('1 Jan 99 00:00 GMT'), Date.UTC(1999, 0, 1))
    assert.equal(parseDate('1 Jan 107 00:00 -0130'), Date.UTC(2007, 0, 1, 1, 30))
    assert.equal(parseDate('1 January 2024 10:00:00 A'), Date.UTC(2024, 0, 1, 10))
    assert.equal(parseDate('1 Jan 2024 10:00'), Date.UTC(2024, 0, 1, 10))
  })

  it('refuses what it cannot read', () => {
    for (const d of ['garbage', '', '1 Foo 2024 10:00', '32 Jan 2024 10:00', '1 Jan 2024 24:00', '1 Jan 2024 10:60'])
      assert.equal(parseDate(d), null)
  })
})

describe('sort and thread keys', () => {
  const e = env(
    'From: "Zoë" <z@x>\r\nTo: g:;, b@y\r\nCc: =?utf-8?q?C=C3=A9?= <c@z>\r\nSubject: Re: hello\r\nDate: Thu, 15 Feb 2007 01:02:03 +0200\r\nMessage-ID: (c) <m@x> junk\r\nIn-Reply-To: foo <p@x> <q@x>\r\n',
  )

  it('precomputes RFC 5256 §3 and RFC 5957 keys', () => {
    assert.deepEqual(sortKeys(e, 42, 7), {
      arrival: 7,
      cc: 'C',
      date: Date.UTC(2007, 1, 14, 23, 2, 3),
      from: 'Z',
      size: 42,
      subject: 'HELLO',
      // a group sorts by its name, as Dovecot does (imaptest sort-addresses, sort-display-to)
      to: 'G',
      displayFrom: 'ZOE\u0308',
      displayTo: 'G',
    })
    const empty = sortKeys(EMPTY_ENVELOPE, 0, 9)
    assert.deepEqual([empty.from, empty.displayTo, empty.date, empty.subject], ['', '', 9, ''])
    assert.equal(sortKeys(env('Date: garbage\r\n'), 0, 5).date, 5)
  })

  it('normalises message ids and reads references', () => {
    assert.deepEqual(messageIds(' <a@b> (c <x@y>) < q "u" @ v > <> junk'), ['<a@b>', '<qu@v>'])
    assert.deepEqual(threadKeys(e, '<r1@x>\r\n <r2@x>', 7), {
      messageId: '<m@x>',
      inReplyTo: '<p@x>',
      references: ['<r1@x>', '<r2@x>'],
      baseSubject: 'HELLO',
      isReply: true,
      date: Date.UTC(2007, 1, 14, 23, 2, 3),
    })
    const none = threadKeys(EMPTY_ENVELOPE, null, 3)
    assert.deepEqual([none.messageId, none.inReplyTo, none.references, none.date], [null, null, [], 3])
  })
})
