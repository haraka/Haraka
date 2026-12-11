/**
 * Haraka v3.4.2 to 3.5.3 protocol and security tests (test/connection.js, test/plugins/tls.js; #3616, GHSA-rp4q-8m6x-c43c,
 * the STARTTLS injection fix, the header-injection fixes, the RFC 5321 fixes of 3.5.x) ported to the sans-IO engine. Each `it` names the v3 test it
 * ports; where v3 tested an internal (soft pause, respond() bookkeeping) the port asserts the observable equivalent.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Reply } from '../src/index.ts'
import { decorate, formatReply, legacyReply } from '../src/index.ts'
import { acceptAll, Harness, inData, inTxn, r, ready } from './support.ts'

const codesAfter = (h: Harness, reply = r(250, 'Message Queued', '2.0.0')) => {
  h.submit({ type: 'reply', reply })
  return h.codes
}

describe('v3 test/connection.js: bare line-feed inside DATA (#3616)', () => {
  it('does not end DATA at <LF>.<CRLF>, and drops the connection', () => {
    const h = inData().push('body\n.\r\nMAIL FROM:<forged@example.com>\r\n')
    assert.equal(h.ended, 0, 'the dot after a bare LF is not a terminator')
    assert.deepEqual(h.codes, [451])
    assert.equal(h.closed, true)
    assert.deepEqual(h.commands, [], 'the smuggled MAIL FROM never runs')
    assert.equal(h.body, '', 'the bare-LF line is not stored as content')
  })

  it('leaves a CRLF line and a real terminator untouched', () => {
    const h = inData().push('body\r\n.\r\n')
    assert.equal(h.body, 'body\r\n')
    assert.equal(h.ended, 1)
    assert.deepEqual(h.codes, [250])
  })

  it('refuses .<LF> (v3 accumulate_data .\\n check)', () => {
    const h = inData().push('body\r\n.\n')
    assert.deepEqual(h.codes, [451])
    assert.equal(h.closed, true)
  })
})

// v3 #3682: a CR run before LF is one line end (sSMTP with PHP 8 mail() writes CR CR LF), so .<CR><CR><LF> ends DATA,
// as at Postfix, which strips every CR before LF. A relay before this one sees that dot at a line start and stuffs it.
describe('v3 test/connection.js: bare CR or LF inside DATA (#3682)', () => {
  for (const bareLineEndings of ['reject', 'normalise'] as const) {
    it(`ends DATA at .<CR><CR><LF>, as Postfix does (${bareLineEndings})`, () => {
      const h = inData({ bareLineEndings }).push('body\r\n.\r\r\nMAIL FROM:<forged@example.com>\r\n')
      assert.equal(h.ended, 1)
      assert.equal(h.body, 'body\r\n', 'the dot line is not stored as content')
      assert.deepEqual(h.codes, [250, 503])
      assert.deepEqual(h.commands, [], 'the smuggled MAIL FROM never runs')
    })

    it(`collapses doubled CRs before LF to CRLF (${bareLineEndings})`, () => {
      const h = inData({ bareLineEndings }).push('one\r\r\n\r\r\r\ntwo\r\r\n.\r\n')
      assert.equal(h.ended, 1)
      assert.equal(h.body, 'one\r\n\r\ntwo\r\n')
      assert.deepEqual(h.codes, [250])
    })

    it(`collapses a CR run split across reads (${bareLineEndings})`, () => {
      const h = inData({ bareLineEndings })
      for (const chunk of ['one\r\r', '\r', '\r\ntwo\r', '\r', '\nthree\r\n.\r', '\r', '\nMAIL FROM:<f@x>\r\n'])
        h.push(chunk)
      assert.equal(h.ended, 1)
      assert.equal(h.body, 'one\r\ntwo\r\nthree\r\n')
      assert.deepEqual(h.commands, [])
    })
  }

  for (const input of ['body\r.\r\n', 'a\rb\r\n', '.\r.\r\n', 'a\r\r\rb\r\n']) {
    it(`drops the connection on a bare CR: ${JSON.stringify(input)}`, () => {
      const h = inData().push(`${input}MAIL FROM:<forged@example.com>\r\n`)
      assert.equal(h.ended, 0)
      assert.deepEqual(h.codes, [451])
      assert.equal(h.closed, true)
      assert.deepEqual(h.commands, [])
    })
  }

  it('refuses a CR run past the line limit, which bounds what is held for the LF', () => {
    const h = inData({ maxDataLine: 8 })
    for (const chunk of [`ab${'\r'.repeat(3)}`, '\r'.repeat(3), '\nc\r\n.\r\n']) h.push(chunk)
    assert.deepEqual(h.codes, [451])
    assert.equal(h.ended, 0)
    assert.equal(h.closed, true)
  })

  // A peer that ends lines on a bare CR or LF reads these as the end of DATA, a CRLF-only one as content
  for (const input of ['two\n.\r\n', 'two\r\n.\n', 'two\n.\n', '\n.\r\n', 'two\r\n.\rx\r\n', 'two\n.\r\r\n']) {
    it(`normalise answers a lone dot beside a bare line ending with 451: ${JSON.stringify(input)}`, () => {
      const h = inData({ bareLineEndings: 'normalise' }).push(`${input}MAIL FROM:<forged@example.com>\r\n.\r\n`)
      assert.equal(h.ended, 0)
      assert.deepEqual(h.codes, [451])
      assert.equal(h.closed, true)
      assert.deepEqual(h.commands, [])
      assert.ok(!h.body.includes('forged'))
    })
  }

  it('normalise answers a client that ends the message with a bare LF, instead of waiting', () => {
    for (const input of ['two\n.\r\n', 'two\r\n.\n']) {
      assert.deepEqual(inData({ bareLineEndings: 'normalise' }).push(input).codes, [451], JSON.stringify(input))
    }
  })

  it('normalise answers a lone dot split from its bare line ending across reads', () => {
    const h = inData({ bareLineEndings: 'normalise' }).push('two\n', '.', '\r', '\n')
    assert.deepEqual(h.codes, [451])
    assert.equal(h.ended, 0)
  })

  it('normalise keeps a dot line with text after a bare line ending, its dot unremoved', () => {
    const h = inData({ bareLineEndings: 'normalise' }).push('a\n.b\r\n.\r\n')
    assert.equal(h.ended, 1)
    assert.equal(h.body, 'a\r\n.b\r\n')
  })

  it('normalise counts a CR run against the line limit: bare CRs end lines until the rest fits', () => {
    const h = inData({ bareLineEndings: 'normalise', maxDataLine: 8 })
    for (const chunk of [`ab${'\r'.repeat(6)}`, '\r'.repeat(4), '\nc\r\n.\r\n']) h.push(chunk)
    assert.equal(h.ended, 1)
    assert.equal(h.body, `ab${'\r\n'.repeat(5)}c\r\n`)
  })
})

// v3 #3717 refuses a HELO/EHLO name that is not a host or address literal; #3724 takes it on submission ports
describe('v3 test/connection.js: an invalid HELO/EHLO name (#3717, #3724)', () => {
  const invalid = [
    'evil)NOTE-INJECTED(x',
    'ssl://mail.example.com',
    '192.168.001.020',
    'printer.123',
    '10.1.1',
    '.local',
    'printer@office',
    'drucker-büro',
  ]
  const hello = (verb: string, host: string) => Buffer.from(`${verb} ${host}\r\n`)
  const helloEvent = (h: Harness) => h.events.find((e) => e.type === 'command')

  it('answers 501, an 8-bit name too', () => {
    for (const host of invalid) {
      const h = new Harness().push(hello('EHLO', host))
      assert.equal(h.out, '501 EHLO syntax error - see RFC 5321 4.1.1.1\r\n', host)
      assert.deepEqual(h.commands, [])
      assert.deepEqual(h.errors, ['syntax'])
    }
  })

  it('with acceptInvalidHello hands the name on, marked invalid', () => {
    for (const verb of ['HELO', 'EHLO'] as const) {
      for (const host of invalid) {
        const h = new Harness({ acceptInvalidHello: true }).push(hello(verb, host))
        assert.deepEqual(h.codes, [250], host)
        const ev = helloEvent(h)
        assert.deepEqual(ev?.type === 'command' && ev.command, { verb, host, invalid: true })
      }
    }
    const latin1 = helloEvent(new Harness({ acceptInvalidHello: true }).push('EHLO drucker-büro\r\n'))
    assert.deepEqual(latin1?.type === 'command' && latin1.command, {
      verb: 'EHLO',
      host: 'drucker-büro',
      invalid: true,
    })
    const ev = helloEvent(new Harness({ acceptInvalidHello: true }).push('EHLO client.test\r\n'))
    assert.deepEqual(ev?.type === 'command' && ev.command, { verb: 'EHLO', host: 'client.test' })
  })

  it('still refuses 8-bit bytes in other commands', () => {
    const h = new Harness({ acceptInvalidHello: true }).push('HELO client.test\r\n', Buffer.from('NOOP ü\r\n'))
    assert.deepEqual(h.codes, [250, 501])
    assert.deepEqual(h.errors, ['non-ascii'])
  })
})

// A peer that drops NULs reads <NUL>.<CRLF> as end of DATA (SMTP smuggling)
describe('v3 test/connection.js: NUL inside DATA (#3722)', () => {
  for (const input of ['body\r\n\0.\r\n', 'a\0b\r\n', '\0\r\n']) {
    it(`drops the connection on a NUL: ${JSON.stringify(input)}`, () => {
      const h = inData().push(`${input}MAIL FROM:<forged@example.com>\r\n.\r\n`)
      assert.equal(h.ended, 0)
      assert.equal(h.out, '554 5.6.0 NUL not allowed in message content\r\n')
      assert.equal(h.closed, true)
      assert.deepEqual(h.errors, ['nul-in-data'])
      assert.deepEqual(h.commands, [])
      assert.ok(!h.body.includes('\0'), 'the NUL line is not stored as content')
      assert.ok(!h.body.includes('forged'), 'nothing after it is stored')
    })
  }

  it('drops the connection on a NUL in a line split across reads, with bare_lf=normalise too', () => {
    const h = inData({ bareLineEndings: 'normalise' }).push('ok\r\nab', 'c\0', '.\r\n.\r\n')
    assert.equal(h.ended, 0)
    assert.deepEqual(h.codes, [554])
    assert.equal(h.closed, true)
    assert.ok(!h.body.includes('\0'))
  })

  it('refuses a NUL past the line limit before wrapping the line', () => {
    const h = inData({ maxDataLine: 8 }).push(`${'x'.repeat(10)}\0\r\n.\r\n`)
    assert.deepEqual(h.codes, [554])
    assert.equal(h.body, '')
  })

  it('leaves BDAT alone: BINARYMIME content may hold NUL (RFC 3030)', () => {
    const h = inTxn().push('BDAT 5 LAST\r\na\0.\r\n')
    assert.equal(h.body, 'a\0.\r\n')
    assert.equal(h.closed, false)
  })
})

describe('v3 test/connection.js: pipelining after end of DATA (GHSA-rp4q-8m6x-c43c)', () => {
  const window = (after: string) => {
    const h = inData()
    h.responder = null
    return h.push(`x\r\n.\r\n${after}`)
  }

  it('refuses a smuggled command group, preserving the reply and bookkeeping', () => {
    const h = window('MAIL FROM:<evil@x>\r\nRCPT TO:<victim@y>\r\nDATA\r\n')
    assert.deepEqual(codesAfter(h), [250, 503, 503, 503])
    assert.equal(h.closed, false, 'connection kept for reuse')
    assert.deepEqual(h.commands, [], 'smuggled group never runs')
  })

  it('refuses a pipelined RSET/MAIL FROM, answering each with 503', () => {
    assert.deepEqual(codesAfter(window('RSET\r\nMAIL FROM:<next@ok>\r\n')), [250, 503, 503])
  })

  it('answers only the DATA reply when a compliant client pipelines nothing', () => {
    assert.deepEqual(codesAfter(window('')), [250])
  })

  it('counts only complete commands, discarding a trailing partial', () => {
    const h = window('MAIL FROM:<a@b>\r\nRSE')
    assert.deepEqual(codesAfter(h), [250, 503])
    h.push('T\r\n')
    assert.deepEqual(h.commands, ['UNKNOWN'], 'the partial bytes were discarded: "T" is its own line')
  })

  it('answers a 503 for an overlong pipelined command', () => {
    const big = `MAIL FROM:<${'a'.repeat(600)}@x>\r\n`
    assert.deepEqual(codesAfter(window(`${big}RCPT TO:<v@y>\r\nDATA\r\n`)), [250, 503, 503, 503])
  })

  it('preserves a deny reply too (no result rewrite)', () => {
    assert.deepEqual(codesAfter(window('MAIL FROM:<a@b>\r\n'), r(550, 'Message denied')), [550, 503])
  })

  it('leaves ordinary replies untouched (flag not set)', () => {
    const h = inTxn()
    h.responder = null
    h.push('RSET\r\nMAIL FROM:<x@y>\r\n')
    h.submit({ type: 'reply', reply: r(250, 'OK') })
    assert.deepEqual(h.codes, [250])
    assert.deepEqual(h.commands, ['RSET', 'MAIL'], 'pipelined MAIL after an ordinary reply runs')
  })

  it('refuses a pipelined QUIT instead of closing the session', () => {
    const h = window('QUIT\r\n')
    assert.deepEqual(codesAfter(h), [250, 503])
    assert.equal(h.closed, false)
  })

  it('keeps reading after the terminator so pipelined bytes are judged (v3 soft pause)', () => {
    const h = window('')
    h.push('MAIL FROM:<a@b>\r\n')
    assert.equal(h.engine.buffered, 17, 'bytes arriving before the reply are held, not run')
    assert.deepEqual(codesAfter(h), [250, 503])
  })

  it('caps a post-DATA flood and disconnects', () => {
    const h = window('')
    h.push(Buffer.alloc(9000, 0x41))
    assert.equal(h.closed, true)
  })

  it('caps a flood arriving in the same read as the end-of-DATA terminator', () => {
    const h = inData()
    h.responder = null
    h.push(Buffer.concat([Buffer.from('.\r\n'), Buffer.alloc(9000, 0x41)]))
    assert.equal(h.closed, true)
  })

  it('does not charge pipelined bytes against the DATA line length limit', () => {
    const h = window('A'.repeat(5000))
    assert.equal(h.closed, false)
    assert.deepEqual(h.errors, [], 'no line-too-long for the finished message')
  })

  it('is one-shot: a compliant next command after the DATA reply is normal', () => {
    const h = window('')
    codesAfter(h)
    h.push('MAIL FROM:<next@ok>\r\n')
    assert.deepEqual(h.commands, ['MAIL'])
  })
})

describe('v3 test/connection.js: pipelined command scheduling', () => {
  it('runs a long pipeline without recursion', () => {
    const h = ready().push('NOOP\r\n'.repeat(20_000))
    assert.equal(h.codes.length, 20_000)
  })
})

describe('v3 test/connection.js: issue #3374 double QUIT prevention', () => {
  it('quit fires only once when two QUITs arrive together', () => {
    const h = ready().push('QUIT\r\nQUIT\r\n')
    assert.deepEqual(h.commands, ['QUIT'])
    assert.deepEqual(h.codes, [221])
  })
})

describe('v3 test/connection.js: header injection', () => {
  it('cmd_helo rejects control chars in the host', () => {
    assert.deepEqual(new Harness().push('HELO evil\x01host\r\n').codes, [501])
  })

  it('cmd_ehlo rejects control chars in the host (bare CR is refused as a line error)', () => {
    assert.deepEqual(new Harness().push('EHLO evil\x7fhost\r\n', 'EHLO evil\rhost\r\n').codes, [501, 500])
  })

  it('cmd_mail / cmd_rcpt refuse control characters before they reach a header or log', () => {
    const h = ready().push('MAIL FROM:<a\x01b@c>\r\n', 'MAIL FROM:<a@b>\r\n', 'RCPT TO:<x\x1b@y>\r\n')
    assert.deepEqual(h.codes, [501, 250, 501])
  })
})

describe('v3 test/connection.js: smtp command/response branches', () => {
  it('cmd_data validates argument/transaction/recipient preconditions', () => {
    const h = ready().push('DATA x\r\n', 'DATA\r\n', 'MAIL FROM:<a@b>\r\n', 'DATA\r\n')
    assert.deepEqual(h.codes, [501, 503, 250, 503])
  })

  it('rcpt deny removes the recipient: DATA after only refused recipients is refused', () => {
    const h = ready()
    h.responder = (ev) =>
      ev.type === 'command' && ev.command.verb === 'RCPT'
        ? { type: 'reply', reply: r(550, 'denied') }
        : ev.type === 'command'
          ? { type: 'reply', reply: r(250, 'ok') }
          : null
    h.push('MAIL FROM:<a@b>\r\n', 'RCPT TO:<x@y>\r\n', 'DATA\r\n')
    assert.deepEqual(h.codes, [250, 550, 503])
  })
})

describe('v3 test/connection.js: respond', () => {
  it('formats multi-line responses from an array and from newline-separated text', () => {
    assert.equal(formatReply({ code: 250, lines: ['a', 'b'] }, false), '250-a\r\n250 b\r\n')
    assert.equal(formatReply({ code: 250, lines: ['a\nb'] }, false), '250-a\r\n250 b\r\n')
  })

  it('sends the bare code when the message is blank (RFC 5321 §4.2, #3703)', () => {
    assert.equal(formatReply({ code: 250, lines: [] }, false), '250\r\n')
    assert.equal(formatReply({ code: 250, enhanced: '2.0.0', lines: [] }, true), '250 2.0.0\r\n')
    for (const blank of [' ', '\n', [], ['', ' ']]) {
      const { reply } = legacyReply('mail', 'CONT', blank)
      assert.equal(formatReply(reply as Reply, false), '250\r\n', JSON.stringify(blank))
    }
    assert.deepEqual(legacyReply('mail', 'CONT', 'a\n \nb').reply?.lines, ['a', 'b'])
    assert.deepEqual(legacyReply('mail', 'CONT', '', { sender: '<a@b>' }).reply?.lines, ['<a@b> OK'])
  })

  it('keeps the uuid on a blank rejection', () => {
    const r550 = decorate({ code: 550, lines: [] }, 'abcdef123', 'mx', 6)
    assert.equal(formatReply(r550, false), '550 [abcdef@mx]\r\n')
  })
})

describe('v3 test/plugins/tls.js: STARTTLS command injection (RFC 3207 §4)', () => {
  it('discards pipelined plaintext before the TLS handshake', () => {
    const h = ready().push('STARTTLS\r\nMAIL FROM:<attacker@evil>\r\nRCPT TO:<victim@x>\r\n')
    h.transport({ type: 'tls-established', tls: {} as never })
    assert.deepEqual(h.commands, ['STARTTLS'])
    assert.equal(h.engine.buffered, 0)
  })

  it('discards plaintext of a legacy plugin-handled STARTTLS too (after: starttls on any reply)', () => {
    const h = new Harness().push('HELO x\r\n')
    h.responder = (ev) =>
      ev.type === 'command' ? { type: 'reply', reply: r(220, 'Go ahead.'), after: 'starttls' } : null
    h.push('STARTTLS\r\nMAIL FROM:<attacker@evil>\r\n')
    assert.deepEqual(h.commands, ['HELO', 'UNKNOWN'], 'v3 tls plugin answers STARTTLS from unrecognized_command')
    assert.equal(h.engine.buffered, 0)
  })
})

describe('v3 test/connection.js: RFC 5321 DATA line limit (#3697)', () => {
  it('keeps a 1000-octet text line intact (RFC 5321 §4.5.3.1.6)', () => {
    const line = `${'x'.repeat(998)}\r\n`
    const h = inData().push(`${line}.\r\n`)
    assert.equal(h.body, line)
    assert.deepEqual(h.errors, [])
  })

  it('does not count the dot added by dot-stuffing toward the limit', () => {
    const h = inData().push(`..${'x'.repeat(997)}\r\n.\r\n`)
    assert.equal(h.body, `.${'x'.repeat(997)}\r\n`)
    assert.deepEqual(h.errors, [])
  })

  it('wraps a text line longer than 1000 octets', () => {
    const h = inData().push(`${'x'.repeat(999)}\r\n.\r\n`)
    assert.equal(h.body, `${'x'.repeat(998)}\r\n x\r\n`)
    assert.deepEqual(h.errors, ['line-too-long'])
  })
})

describe('v3 test/connection.js: ESMTP parameters (RFC 5321 §4.1.1.11, #3701)', () => {
  it('accepts a MAIL parameter named for a keyword a plugin advertised, not on RCPT', () => {
    const h = new Harness({}, null).push('EHLO client.test\r\n')
    h.submit({ type: 'reply', reply: r(250, ['test.local Hello', 'PIPELINING', 'XFOO']) })
    h.responder = acceptAll
    h.clear().push('MAIL FROM:<a@b.test> XFOO=1\r\n', 'RCPT TO:<c@d.test> XFOO\r\n', 'RCPT TO:<c@d.test> XBAR\r\n')
    assert.deepEqual(h.codes, [250, 555, 555])
  })

  it('answers 555 to an unknown parameter and to one of an extension not advertised', () => {
    assert.deepEqual(ready().push('MAIL FROM:<a@b.test> FOO=BAR\r\n').codes, [555])
    const plain = new Harness({}, null).push('EHLO client.test\r\n')
    plain.submit({ type: 'reply', reply: r(250, ['test.local Hello', 'SIZE 1000']) })
    plain.responder = acceptAll
    plain
      .clear()
      .push(
        'MAIL FROM:<a@b.test> RET=HDRS\r\n',
        'MAIL FROM:<a@b.test> AUTH=<>\r\n',
        'MAIL FROM:<a@b.test> SIZE=abc\r\n',
      )
    assert.deepEqual(plain.codes, [555, 555, 501])
  })
})

describe('v3 test/connection.js: RFC 5321 reply codes (#3705)', () => {
  it('421 to an overlong command line, which closes the session (§3.8)', () => {
    const h = ready().push(`MAIL FROM:<${'a'.repeat(600)}`)
    assert.deepEqual(h.codes, [421])
    assert.match(h.out, /^421 4\.5\.2 Command line too long\r\n$/)
    assert.equal(h.closed, true)
  })

  it('501 to VRFY with no argument (§4.1.1.6)', () => {
    const h = ready().push('VRFY\r\n', 'VRFY  \r\n', 'VRFY user@example.com\r\n')
    assert.deepEqual(h.codes, [501, 501, 252])
    assert.match(h.out, /^501 5\.5\.4 Syntax: VRFY <string>\r\n/)
    assert.deepEqual(h.commands, ['VRFY'])
  })
})
