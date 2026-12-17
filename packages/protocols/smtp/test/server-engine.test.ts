import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  advertise,
  auth,
  createExtensionRegistry,
  eightBitMime,
  binaryMime,
  chunking,
  enhancedStatusCodes,
  pipelining,
  starttls,
} from '../src/index.ts'
import type { SmtpServerInput } from '../src/index.ts'
import { acceptAll, Harness, inData, inTxn, plainSession, type Responder, r, ready } from './support.ts'

const lines = (h: Harness) => h.out.split('\r\n').filter(Boolean)

describe('server engine: session', () => {
  it('writes the banner, answers EHLO without enhanced codes and MAIL with them', () => {
    const h = new Harness({}, undefined, false)
    h.submit({ type: 'banner', reply: r(220, 'test.local ESMTP', '2.0.0') })
    assert.equal(h.out, '220 test.local ESMTP\r\n')
    h.clear().push('EHLO client.test\r\n')
    assert.match(h.out, /^250-test.local Hello\r\n250-PIPELINING\r\n/)
    assert.match(h.out, /250 MT-PRIORITY\r\n$/)
    h.clear().push('MAIL FROM:<a@b.test>\r\n')
    assert.equal(h.out, '250 2.1.0 Sender OK\r\n')
  })

  it('passes pause-reading and resume-reading through for DATA backpressure', () => {
    const h = inData()
    h.clear().submit({ type: 'pause-reading' })
    assert.deepEqual(h.actions, [{ type: 'pause-reading' }])
    h.clear().submit({ type: 'resume-reading' })
    assert.deepEqual(h.actions, [{ type: 'resume-reading' }])
  })

  // RFC 2034 §4: a server supporting the extension codes its replies whether or not the client used EHLO
  it('keeps enhanced codes after HELO, except on the HELO reply and 3xx', () => {
    const h = new Harness().push('HELO c\r\n', 'MAIL FROM:<a@b>\r\n', 'RCPT TO:<x@y>\r\n', 'DATA\r\n', '.\r\n')
    assert.deepEqual(lines(h), [
      '250 test.local Hello',
      '250 2.1.0 Sender OK',
      '250 2.1.5 Recipient OK',
      '354 go ahead',
      '250 2.0.0 Message queued',
    ])
  })

  it('codes replies before any HELO, but not a refused HELO/EHLO', () => {
    const h = new Harness().push('NOOP\r\n', 'MAIL FROM:<a@b>\r\n', 'EHLO\r\n', 'HELO .local\r\n')
    assert.deepEqual(lines(h).slice(0, 2), ['250 2.0.0 OK', '503 5.5.1 Use EHLO/HELO before MAIL'])
    assert.doesNotMatch(lines(h).slice(2).join('\n'), / \d\.\d+\.\d+ /)
    assert.deepEqual(h.codes.slice(2), [501, 501])
  })

  it('never codes a 3xx reply', () => {
    const h = new Harness({}, (ev, x) =>
      ev.type === 'command' && ev.command.verb === 'DATA'
        ? { type: 'reply', reply: r(354, 'go ahead', '2.0.0') }
        : acceptAll(ev, x),
    )
    h.push('EHLO c\r\n', 'MAIL FROM:<a@b>\r\n', 'RCPT TO:<x@y>\r\n', 'DATA\r\n')
    assert.equal(lines(h).at(-1), '354 go ahead')
  })

  it('keeps enhanced codes before and after LHLO, except on the LHLO reply', () => {
    const h = new Harness({ mode: 'lmtp' }).push('NOOP\r\n', 'LHLO c\r\n')
    assert.deepEqual(lines(h).slice(0, 2), ['250 2.0.0 OK', '250-test.local Hello'])
  })

  it('runs a whole transaction and hands over the body dot-unstuffed', () => {
    const h = inData().push('Subject: hi\r\n\r\n..dot\r\n.x\r\nmid.dle\r\n.\r\n')
    assert.equal(h.body, 'Subject: hi\r\n\r\n.dot\r\nx\r\nmid.dle\r\n')
    assert.equal(h.ended, 1)
    assert.deepEqual(lines(h), ['250 2.0.0 Message queued'])
    h.clear().push('MAIL FROM:<x@y>\r\n')
    assert.deepEqual(h.codes, [250], 'a new transaction may start')
  })

  it('treats input before the banner as an early talker and runs it after the banner', () => {
    const h = new Harness({}, undefined, false).push('EHLO x\r\n')
    assert.deepEqual(h.errors, ['early-talker'])
    assert.equal(h.out, '')
    h.push('NOOP\r\n')
    assert.deepEqual(h.errors, ['early-talker'], 'reported once')
    h.submit({ type: 'banner', reply: r(220, 'hi') })
    assert.deepEqual(h.commands, ['EHLO', 'NOOP'])
  })

  it('holds the banner for earlyTalkerDelayMs', () => {
    const h = new Harness({ earlyTalkerDelayMs: 500 }, undefined, false)
    h.submit({ type: 'banner', reply: r(220, 'hi') })
    assert.deepEqual(h.actions, [{ type: 'set-timer', name: 'banner', ms: 500 }])
    h.push('EHLO x\r\n')
    assert.deepEqual(h.errors, ['early-talker'])
    h.transport({ type: 'timer', name: 'banner' })
    assert.match(h.out, /^220 hi\r\n250-/)
    h.clear().transport({ type: 'timer', name: 'banner' })
    assert.equal(h.out, '', 'a late banner timer is ignored')
    assert.throws(() => h.submit({ type: 'banner', reply: r(220, 'again') }), /banner already sent/)
  })

  it('closes after a 421 banner and keeps a 554 banner session open', () => {
    const closed = new Harness({}, undefined, false).submit({ type: 'banner', reply: r(421, 'busy') })
    assert.equal(closed.closed, true)
    assert.deepEqual(closed.events, [{ type: 'closed' }])
    const loop = new Harness({}, null, false).submit({ type: 'banner', reply: r(554, 'go away') })
    assert.equal(loop.closed, false)
  })

  it('refuses replies nobody asked for and ignores input after close', () => {
    const h = ready()
    assert.throws(() => h.submit({ type: 'reply', reply: r(250, 'x') }), /no command/)
    assert.deepEqual(h.engine.push(new Uint8Array(0)), [])
    h.push('QUIT\r\n')
    assert.deepEqual(h.codes, [221])
    assert.equal(h.closed, true)
    assert.deepEqual(h.engine.push(Buffer.from('NOOP\r\n')), [])
    assert.deepEqual(h.engine.submit({ type: 'reply', reply: r(250, 'x') }), [])
    assert.deepEqual(h.engine.transport({ type: 'eof' }), [])
  })

  it('accepts a plain Uint8Array and reports buffered bytes', () => {
    const h = ready({}).push(new Uint8Array(Buffer.from('NOOP')))
    assert.equal(h.engine.buffered, 4)
    h.push('\r\n')
    assert.equal(h.engine.buffered, 0)
    assert.deepEqual(h.codes, [250])
  })

  it('closes on an explicit then=close and on QUIT', () => {
    const h = new Harness({}, null)
    h.push('NOOP\r\n').submit({ type: 'reply', reply: r(250, 'bye'), after: 'close' })
    assert.equal(h.closed, true)
  })

  it('emits closed on eof, with the error', () => {
    const h = ready().transport({ type: 'eof', error: new Error('reset') })
    assert.equal(h.events.at(-1)?.type, 'closed')
    assert.equal((h.events.at(-1) as { error?: Error }).error?.message, 'reset')
    const plain = ready().transport({ type: 'eof' })
    assert.deepEqual(plain.events, [{ type: 'closed' }])
  })

  it('answers the idle timer with 421 and closes; ignores other transport events', () => {
    const h = ready().transport({ type: 'drained' }).transport({ type: 'compressed' })
    h.transport({ type: 'timer', name: 'other' })
    assert.equal(h.out, '')
    h.transport({ type: 'timer', name: 'idle' })
    assert.equal(h.out, '421 4.4.2 Timeout, closing connection\r\n')
    assert.equal(h.closed, true)
    assert.equal((h.events.at(-1) as { error?: Error }).error?.message, 'idle timeout')
    assert.deepEqual(ready().submit({ type: 'extensions-changed' }).out, '')
  })

  it('counts errors and closes at maxErrors', () => {
    const h = ready({ maxErrors: 3 }).push('FOO\r\n', 'RCPT TO:<a@b>\r\n', 'NOOP\r\n', 'BAR\r\n')
    assert.deepEqual(h.codes, [500, 503, 250, 500, 421])
    assert.equal(h.closed, true)
    assert.ok(h.errors.includes('too-many-errors'))
  })

  it('drops the input behind a close', () => {
    const h = ready({ maxErrors: 3 }).push(`FOO\r\nFOO\r\nFOO\r\n${'NOOP\r\n'.repeat(3000)}`)
    assert.deepEqual(h.codes, [500, 500, 500, 421])
    assert.equal(h.engine.buffered, 0)
  })

  it('clears the transaction after XCLIENT is accepted', () => {
    const h = inTxn({})
    h.responder = (ev) =>
      ev.type === 'command' && ev.command.verb === 'UNKNOWN' ? { type: 'reply', reply: r(220, 'new client') } : null
    h.push('XCLIENT ADDR=1.2.3.4\r\n')
    h.responder = null
    h.push('RCPT TO:<x@y>\r\n')
    assert.deepEqual(h.codes, [220, 503])
  })

  it('forgets the login after XCLIENT is accepted: AUTH reaches the session again', () => {
    const h = ready().push('AUTH PLAIN AGFAYg==\r\n')
    h.responder = (ev) =>
      ev.type === 'command' && ev.command.verb === 'UNKNOWN' ? { type: 'reply', reply: r(220, 'new client') } : null
    h.push('XCLIENT ADDR=1.2.3.4\r\n')
    h.push('AUTH PLAIN AGFAYg==\r\n')
    assert.deepEqual(h.codes, [235, 220])
    assert.equal(h.commands.at(-1), 'AUTH')
  })
})

describe('server engine: sequence and parameters', () => {
  it('needs HELO/EHLO before MAIL and MAIL before RCPT and DATA', () => {
    const h = new Harness().push('MAIL FROM:<a@b>\r\n', 'RCPT TO:<a@b>\r\n', 'DATA\r\n', 'EHLO x\r\n', 'DATA\r\n')
    assert.deepEqual(h.codes, [503, 503, 503, 250, 503])
    assert.deepEqual(h.commands, ['EHLO'])
    assert.match(h.out, /Use EHLO\/HELO before MAIL/)
    assert.deepEqual(new Set(h.errors), new Set(['bad-sequence']))
  })

  it('refuses DATA without recipients: 503, or 554 when pipelined RCPTs all failed (RFC 2920 §3.1)', () => {
    const h = ready()
    h.push('MAIL FROM:<a@b>\r\n', 'DATA\r\n')
    assert.deepEqual(h.codes, [250, 503])
    h.responder = (ev) =>
      ev.type === 'command' && ev.command.verb === 'RCPT' ? { type: 'reply', reply: r(550, 'no', '5.1.1') } : null
    h.clear().push('RCPT TO:<x@y>\r\n', 'DATA\r\n')
    assert.deepEqual(h.codes, [550, 503], 'not pipelined: 503')
    h.clear().push('RCPT TO:<x@y>\r\nDATA\r\n')
    assert.deepEqual(h.codes, [550, 554])
  })

  // RFC 2920 §3.1: the client sent DATA or BDAT before it could see the RCPT replies, so this is no protocol error
  it('reports DATA and BDAT pipelined behind RCPTs that all failed as no-valid-recipients', () => {
    const rejectRcpt: Responder = (ev, h) =>
      ev.type === 'command' && ev.command.verb === 'RCPT'
        ? { type: 'reply', reply: r(550, 'no', '5.1.1') }
        : acceptAll(ev, h)
    const data = ready()
    data.responder = rejectRcpt
    data.clear().push('MAIL FROM:<a@b>\r\nRCPT TO:<x@y>\r\nDATA\r\n')
    assert.deepEqual(data.codes, [250, 550, 554])
    assert.deepEqual(data.errors, ['no-valid-recipients'])

    const bdat = ready()
    bdat.responder = rejectRcpt
    bdat.clear().push('MAIL FROM:<a@b>\r\nRCPT TO:<x@y>\r\nBDAT 5 LAST\r\nhelloNOOP\r\n')
    assert.deepEqual(bdat.codes, [250, 550, 503, 250], 'the chunk is read and discarded')
    assert.deepEqual(bdat.errors, ['no-valid-recipients'])
    assert.deepEqual(bdat.commands, ['MAIL', 'RCPT', 'NOOP'])
  })

  it('keeps DATA and BDAT with no RCPT tried, or not pipelined, a bad sequence', () => {
    const h = ready().push('MAIL FROM:<a@b>\r\n', 'DATA\r\n', 'BDAT 2 LAST\r\nhi', 'RSET\r\n', 'BDAT 2\r\nhi')
    assert.deepEqual(h.codes, [250, 503, 503, 250, 503])
    assert.deepEqual(h.errors, ['bad-sequence', 'bad-sequence', 'bad-sequence'])
    h.responder = (ev, x) =>
      ev.type === 'command' && ev.command.verb === 'RCPT'
        ? { type: 'reply', reply: r(550, 'no', '5.1.1') }
        : acceptAll(ev, x)
    h.clear().push('MAIL FROM:<a@b>\r\n', 'RCPT TO:<x@y>\r\n', 'DATA\r\n', 'BDAT 2 LAST\r\nhi')
    assert.deepEqual(h.codes, [250, 550, 503, 503])
    assert.deepEqual(h.errors, ['bad-sequence', 'bad-sequence'])
  })

  it('refuses a nested MAIL and keeps the open transaction (RFC 5321 §4.1.4, v3 #3696)', () => {
    const h = inTxn().push('MAIL FROM:<x@y>\r\n', 'RCPT TO:<e@f>\r\n', 'DATA\r\n')
    assert.deepEqual(h.codes, [503, 250, 354])
    assert.match(h.out, /^503 5.5.1 Nested MAIL command\r\n/)
    assert.deepEqual(h.commands, ['RCPT', 'DATA'], 'the session never sees the nested MAIL')
  })

  it('checks parameters against what was advertised (RFC 5321 §4.1.1.11)', () => {
    const helo = new Harness().push('HELO x\r\n', 'MAIL FROM:<a@b> SIZE=10\r\n')
    assert.deepEqual(helo.codes, [250, 555])
    const h = ready().push(
      'MAIL FROM:<a@b> FOO=1\r\n',
      'MAIL FROM:<a@b> RET=BAD\r\n',
      'MAIL FROM:<a@b> SIZE=2000000\r\n',
      'MAIL FROM:<a@b> NOTIFY=NEVER\r\n',
      'MAIL FROM:<a@b> SIZE=20 BODY=8BITMIME RET=HDRS ENVID=x AUTH=<> BY=60;R MT-PRIORITY=1\r\n',
      'RCPT TO:<c@d> NOTIFY=SUCCESS,DELAY ORCPT=rfc822;c+40d\r\n',
      'RCPT TO:<c@d> RET=FULL\r\n',
    )
    assert.deepEqual(h.codes, [555, 501, 552, 555, 250, 250, 555])
    assert.match(h.out, /555 5.5.4 Unsupported parameter FOO/)
    assert.match(h.out, /552 5.3.4 /)
  })

  it('needs SMTPUTF8 on MAIL for UTF-8 addresses (RFC 6531 §3.4)', () => {
    const h = ready().push(
      Buffer.from('MAIL FROM:<ü@b.test>\r\n'),
      Buffer.from('MAIL FROM:<a@b.test>\r\n'),
      Buffer.from('RCPT TO:<ü@d.test>\r\n'),
      'RSET\r\n',
      Buffer.from('MAIL FROM:<ü@b.test> SMTPUTF8\r\n'),
      Buffer.from('RCPT TO:<ü@d.test>\r\n'),
    )
    assert.deepEqual(h.codes, [553, 250, 553, 250, 250, 250])
    const ev = h.events.findLast((e) => e.type === 'command')
    assert.deepEqual(ev?.type === 'command' && ev.command, {
      verb: 'RCPT',
      to: { raw: 'ü@d.test', utf8: true },
      params: {},
    })
  })

  it('refuses 8-bit command bytes without SMTPUTF8, invalid UTF-8 always', () => {
    const helo = new Harness().push('HELO x\r\n', Buffer.from('NOOP ü\r\n'))
    assert.deepEqual(helo.codes, [250, 501])
    assert.ok(helo.errors.includes('non-ascii'))
    const h = ready().push(Buffer.from([0x4e, 0x4f, 0x4f, 0x50, 0x20, 0xff, 0x0d, 0x0a]))
    assert.deepEqual(h.codes, [501])
  })

  it('requires BDAT for BODY=BINARYMIME, offered only with BINARYMIME and CHUNKING', () => {
    const h = ready().push('MAIL FROM:<a@b> BODY=BINARYMIME\r\n', 'RCPT TO:<c@d>\r\n', 'DATA\r\n')
    assert.deepEqual(h.codes, [250, 250, 503])
    const extensions = createExtensionRegistry([eightBitMime, enhancedStatusCodes])
    const h2 = new Harness({ extensions }, null).push('EHLO x\r\n')
    h2.submit({ type: 'reply', reply: r(250, ['hi', '8BITMIME', 'BINARYMIME']) })
    h2.responder = null
    h2.clear().push('MAIL FROM:<a@b> BODY=BINARYMIME\r\n')
    assert.deepEqual(h2.codes, [555])
    const h3 = new Harness({ extensions: createExtensionRegistry([eightBitMime, binaryMime, chunking]) }, null)
    h3.push('EHLO x\r\n').submit({ type: 'reply', reply: r(250, ['hi', '8BITMIME', 'CHUNKING']) })
    h3.clear().push('MAIL FROM:<a@b> BODY=BINARYMIME\r\n')
    assert.deepEqual(h3.codes, [555])
  })

  it('enforces RFC 9422 LIMITS', () => {
    const h = ready({ limits: { MAILMAX: 1, RCPTMAX: 2, RCPTDOMAINMAX: 1 } }).push(
      'MAIL FROM:<a@b>\r\n',
      'RCPT TO:<x@one.test>\r\n',
      'RCPT TO:<y@two.test>\r\n',
      'RCPT TO:<y@ONE.test>\r\n',
      'RCPT TO:<z@one.test>\r\n',
      'RSET\r\n',
      'MAIL FROM:<a@b>\r\n',
    )
    assert.deepEqual(h.codes, [250, 250, 452, 250, 452, 250, 452])
  })

  it('counts refused RCPT commands toward RCPTMAX (RFC 9422 §4.2)', () => {
    const h = ready({ limits: { RCPTMAX: 2 } }).push('MAIL FROM:<a@b>\r\n')
    h.responder = (ev) => (ev.type === 'command' ? { type: 'reply', reply: r(550, 'no') } : null)
    h.push('RCPT TO:<x@one.test>\r\n', 'RCPT TO:<y@one.test>\r\n', 'RCPT TO:<z@one.test>\r\n')
    assert.deepEqual(h.codes, [250, 550, 550, 452])
  })

  it('forgets the transaction on a refused MAIL or DATA, keeps it on a refused RSET', () => {
    const h = ready()
    h.responder = (ev) => (ev.type === 'command' ? { type: 'reply', reply: r(550, 'no') } : null)
    h.push('MAIL FROM:<a@b>\r\n')
    h.responder = null
    h.push('RCPT TO:<c@d>\r\n')
    assert.deepEqual(h.codes, [550, 503])
    const d = inTxn()
    d.responder = (ev) => (ev.type === 'command' ? { type: 'reply', reply: r(554, 'no data') } : null)
    d.push('DATA\r\n', 'RSET\r\n')
    d.responder = null
    d.push('RCPT TO:<c@d>\r\n')
    assert.deepEqual(d.codes, [554, 554, 503])
    const rs = inTxn()
    rs.responder = (ev) => (ev.type === 'command' ? { type: 'reply', reply: r(450, 'later') } : null)
    rs.push('RSET\r\n')
    rs.responder = null
    rs.push('MAIL FROM:<a@b>\r\n')
    assert.deepEqual(rs.codes, [450, 503])
  })

  it('clears HELO state when the session refuses it; a new EHLO resets the transaction', () => {
    const h = new Harness()
    h.responder = (ev) => (ev.type === 'command' ? { type: 'reply', reply: r(550, 'bad helo') } : null)
    h.push('EHLO bad\r\n')
    h.responder = null
    h.push('MAIL FROM:<a@b>\r\n')
    assert.deepEqual(h.codes, [550, 503])
    const t = inTxn().push('EHLO again\r\n', 'RCPT TO:<x@y>\r\n')
    assert.deepEqual(t.codes, [250, 503])
  })

  it('passes VRFY, EXPN, HELP, NOOP and unknown verbs to the session', () => {
    const h = ready().push('VRFY a\r\n', 'EXPN b\r\n', 'HELP\r\n', 'NOOP\r\n', 'XYZZY plugh\r\n')
    assert.deepEqual(h.commands, ['VRFY', 'EXPN', 'HELP', 'NOOP', 'UNKNOWN'])
    assert.deepEqual(h.codes, [252, 214, 214, 250, 500])
  })

  it('answers syntax errors itself', () => {
    const h = ready().push('MAIL FROM:<a@b\r\n', 'DATA now\r\n')
    assert.deepEqual(h.codes, [501, 501])
    assert.deepEqual(h.errors, ['syntax', 'syntax'])
    assert.deepEqual(h.commands, [])
  })
})

describe('server engine: line rules', () => {
  it('refuses a bare LF or bare CR in a command (RFC 5321 §2.3.8)', () => {
    const h = ready().push('NOOP\n', 'NO\rOP\r\n', '\n')
    assert.deepEqual(h.codes, [500, 500, 500])
    assert.deepEqual(h.errors, ['bare-line-ending', 'bare-line-ending', 'bare-line-ending'])
    assert.deepEqual(h.commands, [])
  })

  it('normalise takes a command ending in a bare LF, still refuses a bare CR', () => {
    const h = new Harness({ bareLineEndings: 'normalise' }).push(
      'EHLO client.test\n',
      'NOOP\n',
      'NO\rOP\r\n',
      'NO\rOP\n',
    )
    assert.deepEqual(h.codes, [250, 250, 500, 500])
    assert.deepEqual(h.commands, ['EHLO', 'NOOP'])
    assert.deepEqual(h.errors, ['bare-line-ending', 'bare-line-ending'])
    const auth = ready({ bareLineEndings: 'normalise' }).push('AUTH PLAIN\n', 'AGFAYg==\n')
    assert.deepEqual(auth.codes, [334, 235])
  })

  it('closes on an over-long command line, terminated or not', () => {
    const h = ready().push(`NOOP ${'x'.repeat(600)}`)
    assert.equal(h.out, '421 4.5.2 Command line too long\r\n')
    assert.equal(h.closed, true)
    const t = ready().push(`NOOP ${'x'.repeat(506)}\r\n`)
    assert.deepEqual(t.codes, [421])
    const fits = ready().push(`NOOP ${'x'.repeat(505)}\r\n`)
    assert.deepEqual(fits.codes, [250])
  })

  it('answers a TLS ClientHello on a plaintext port and closes', () => {
    const h = new Harness().push(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01]))
    assert.equal(h.out, '501 5.5.2 SSL attempted over a non-SSL socket\r\n')
    assert.equal(h.closed, true)
    const notTls = new Harness().push(Buffer.from([0x16, 0x03, 0x09, 0x0d, 0x0a]))
    assert.equal(notTls.closed, false)
    const short = new Harness().push(Buffer.from([0x16, 0x03]))
    assert.equal(short.out, '')
  })
})

describe('server engine: pipelining (RFC 2920)', () => {
  it('runs a pipelined group one command at a time, in order, flagged as pipelined', () => {
    const h = ready().push('MAIL FROM:<a@b>\r\nRCPT TO:<c@d>\r\nRCPT TO:<e@f>\r\nDATA\r\n')
    assert.deepEqual(h.commands, ['MAIL', 'RCPT', 'RCPT', 'DATA'])
    assert.deepEqual(
      h.events.flatMap((e) => (e.type === 'command' ? [e.pipelined] : [])),
      [false, true, true, true],
    )
    assert.deepEqual(h.codes, [250, 250, 250, 354])
    assert.deepEqual(h.errors, [])
  })

  it('sends the replies one answer releases as a single write', () => {
    const h = ready()
    h.responder = null
    h.push('MAIL FROM:<a@b>\r\nRCPT TO:<c@d\r\n')
    const writes = h.engine.submit({ type: 'reply', reply: r(250, 'OK', '2.1.0') }).filter((a) => a.type === 'write')
    assert.equal(writes.length, 1)
    assert.match(Buffer.from((writes[0] as { bytes: Uint8Array }).bytes).toString(), /^250 2\.1\.0 OK\r\n501 /)
  })

  it('flags an early talker when a non-pipelinable command is not last in its group', () => {
    const h = ready()
    h.responder = null
    h.push('NOOP\r\nNOOP\r\n')
    assert.deepEqual(h.errors, ['early-talker'])
    const ok = ready()
    ok.responder = null
    ok.push('MAIL FROM:<a@b>\r\nRCPT TO:<c@d>\r\n')
    assert.deepEqual(ok.errors, [])
  })

  it('flags any pipelining when PIPELINING was not advertised', () => {
    const h = new Harness().push('HELO x\r\n')
    h.responder = null
    h.push('MAIL FROM:<a@b>\r\nRCPT TO:<c@d>\r\n')
    assert.deepEqual(h.errors, ['early-talker'])
  })

  it('takes message lines pipelined after DATA as data once 354 is sent', () => {
    const h = inTxn().push('DATA\r\nbody\r\n.\r\n')
    assert.equal(h.body, 'body\r\n')
    assert.deepEqual(h.codes, [354, 250])
  })

  it('buffers a pipelined BDAT LAST chunk over 1 MiB behind a pending MAIL reply (RFC 3030)', () => {
    const size = 2 * 1024 * 1024
    const h = ready({ maxMessageBytes: 4 * 1024 * 1024 })
    let mail: SmtpServerInput | null = null
    h.responder = (ev, x) => {
      if (ev.type === 'command' && ev.command.verb === 'MAIL') {
        mail = { type: 'reply', reply: r(250, 'Sender OK', '2.1.0') }
        return null
      }
      return acceptAll(ev, x)
    }
    h.push(`MAIL FROM:<a@b>\r\nRCPT TO:<c@d>\r\nBDAT ${size} LAST\r\n`)
    const chunk = Buffer.alloc(64 * 1024, 0x61)
    for (let n = 0; n < size; n += chunk.length) h.push(chunk)
    assert.equal(h.closed, false)
    assert.deepEqual(h.errors, [])
    h.responder = acceptAll
    h.submit(mail as unknown as SmtpServerInput)
    assert.equal(h.body.length, size)
    assert.deepEqual(h.codes, [250, 250, 250])
  })
})

describe('server engine: DATA', () => {
  it('finds the terminator split across chunks', () => {
    for (const parts of [
      ['a\r\n', '.', '\r\n'],
      ['a\r\n.', '\r', '\n'],
      ['a\r', '\n.\r\n'],
      ['a\r\n', '.', '.b\r\n.\r\n'],
      ['a\r\n', '..', 'b\r\n.\r\n'],
      ['a\r\n.\r', '\n'],
    ]) {
      const h = inData().push(...parts)
      assert.equal(h.ended, 1, JSON.stringify(parts))
      assert.equal(h.body, parts.join('').includes('..b') ? 'a\r\n.b\r\n' : 'a\r\n', JSON.stringify(parts))
    }
  })

  it('counts carried lookahead bytes as buffered', () => {
    const h = inData().push('a\r\n.')
    assert.equal(h.engine.buffered, 1)
  })

  it('ends on an immediate terminator', () => {
    const h = inData().push('.\r\n')
    assert.equal(h.body, '')
    assert.equal(h.ended, 1)
  })

  it('refuses a bare LF in DATA, and <LF>.<CRLF> does not end it (SMTP smuggling)', () => {
    const h = inData().push('body\n.\r\nMAIL FROM:<forged@x>\r\n')
    assert.equal(h.out, '451 4.5.0 Bare line-feed; see https://haraka.github.io/barelf/\r\n')
    assert.equal(h.ended, 0)
    assert.equal(h.closed, true)
    assert.deepEqual(h.commands, [])
    assert.equal(h.body, '', 'the bare-LF line is not stored')
    assert.ok(h.errors.includes('bare-line-ending'))
  })

  it('refuses .<LF>, a bare CR, and a bare LF at the very start, naming the character found', () => {
    const lf = '451 4.5.0 Bare line-feed; see https://haraka.github.io/barelf/\r\n'
    const cr = '451 4.5.0 Bare carriage-return; see https://haraka.github.io/barelf/\r\n'
    for (const [input, out] of [
      ['a\r\n.\nQUIT\r\n', lf],
      ['a\rb\r\n.\r\n', cr],
      ['\n.\r\n', lf],
      ['a\r\n.\rx\r\n.\r\n', cr],
    ]) {
      const h = inData().push(input as string)
      assert.equal(h.out, out, JSON.stringify(input))
      assert.equal(h.ended, 0)
      assert.equal(h.closed, true)
    }
    assert.equal(inData().push('a\r', 'b\r\n.\r\n').out, cr)
    // normalised, the bare ending before a lone dot is still refused: it is the one that would end DATA downstream
    assert.equal(inData({ bareLineEndings: 'normalise' }).push('a\n.\r\n').out, lf)
    assert.equal(inData({ bareLineEndings: 'normalise' }).push('a\r.\r\n').out, cr)
  })

  it('normalises bare line endings to CRLF when asked, and still needs CRLF.CRLF to end', () => {
    const h = inData({ bareLineEndings: 'normalise' }).push('a\nb\rc\r\n\nd\r\n.\r\n')
    assert.equal(h.ended, 1)
    assert.equal(h.body, 'a\r\nb\r\nc\r\n\r\nd\r\n')
    assert.deepEqual(h.codes, [250])
    const tail = inData({ bareLineEndings: 'normalise' }).push('a\r', 'b\r\n.\r\n')
    assert.equal(tail.body, 'a\r\nb\r\n')
  })

  it('wraps lines longer than maxDataLine (v3 behaviour) and reports it once', () => {
    const h = inData({ maxDataLine: 10 }).push(`${'x'.repeat(20)}\r\n`, `${'y'.repeat(9)}\r\n.\r\n`)
    assert.equal(h.body, 'xxxxxxxx\r\n xxxxxxx\r\n xxxxx\r\nyyyyyyyy\r\n y\r\n')
    assert.deepEqual(h.errors, ['line-too-long'])
    const exact = inData({ maxDataLine: 10 }).push(`${'x'.repeat(8)}\r\n.\r\n`)
    assert.equal(exact.body, 'xxxxxxxx\r\n')
    const split = inData({ maxDataLine: 10 }).push('xxxxx', 'xxxxxx\r\n.\r\n')
    assert.equal(split.body, 'xxxxxxxx\r\n xxx\r\n')
  })

  it('stops handing over data past maxMessageBytes, still ends the message', () => {
    const h = inData({ maxMessageBytes: 10 }).push('0123456\r\n', 'more\r\n', 'x\r\n.\r\n')
    assert.equal(h.body, '0123456\r\n')
    assert.deepEqual(h.errors, ['message-too-large'])
    assert.equal(h.ended, 1)
  })

  it('refuses every command pipelined after end of DATA, one 503 each (GHSA-rp4q-8m6x-c43c)', () => {
    const h = inData()
    h.responder = null
    h.push('body\r\n.\r\nMAIL FROM:<evil@x>\r\nRCPT TO:<v@y>\r\nDATA\r\nRSE')
    h.push('T\r\nQUIT\r\npartial')
    h.submit({ type: 'reply', reply: r(250, 'Message Queued', '2.0.0') })
    assert.deepEqual(
      lines(h).map((l) => l.slice(0, 3)),
      ['250', '503', '503', '503', '503', '503'],
    )
    assert.equal(h.closed, false, 'a pipelined QUIT does not close the session')
    assert.deepEqual(h.commands, [])
    assert.deepEqual(h.errors.slice(-5), Array(5).fill('pipelined-after-data'))
    h.responder = null
    h.clear().push('MAIL FROM:<next@ok>\r\n')
    assert.deepEqual(h.commands, ['MAIL'], 'one-shot: the next command runs normally')
  })

  it('keeps a deny reply when refusing pipelined commands, and answers only the reply when none came', () => {
    const h = inData()
    h.responder = null
    h.push('.\r\nMAIL FROM:<a@b>\r\n').submit({ type: 'reply', reply: r(550, 'denied') })
    assert.deepEqual(h.codes, [550, 503])
    const clean = inData()
    clean.responder = null
    clean.push('.\r\n').submit({ type: 'reply', reply: r(250, 'ok') })
    assert.deepEqual(clean.codes, [250])
  })

  it('closes on a flood after end of DATA, in the terminator read or later', () => {
    const h = inData()
    h.responder = null
    h.push(Buffer.concat([Buffer.from('.\r\n'), Buffer.alloc(9000, 0x41)]))
    assert.equal(h.closed, true)
    assert.equal(h.out, '')
    const later = inData()
    later.responder = null
    later.push('.\r\n', Buffer.alloc(5000, 0x41))
    assert.equal(later.closed, false)
    later.push(Buffer.alloc(5000, 0x41))
    assert.equal(later.closed, true)
  })
})

describe('server engine: lines pipelined after end of data (GHSA-rp4q-8m6x-c43c)', () => {
  /** Answers everything but the end of data, whose reply the test submits: a slow queue write. */
  const slowQueue: Responder = (ev, h) => (ev.type === 'data' && ev.last ? null : acceptAll(ev, h))
  const queued = { type: 'reply', reply: r(250, 'Message queued', '2.0.0') } as const

  it('refuses a QUIT sent with the terminator or before the reply, then answers the next QUIT', () => {
    for (const chunks of [['body\r\n.\r\nQUIT\r\n'], ['body\r\n.\r\n', 'QUIT\r\n']]) {
      const h = inData()
      h.responder = slowQueue
      h.push(...chunks)
      assert.equal(h.out, '')
      h.submit(queued)
      assert.deepEqual(h.codes, [250, 503])
      assert.deepEqual(h.errors, ['pipelined-after-data'])
      h.push('QUIT\r\n')
      assert.deepEqual(h.codes, [250, 503, 221])
      assert.equal(h.closed, true)
    }
  })

  it('LMTP: refuses a QUIT after the dot behind the per-recipient replies', () => {
    const h = new Harness({ mode: 'lmtp' }).push('LHLO x\r\n', 'MAIL FROM:<a@b>\r\n', 'RCPT TO:<x@y>\r\n')
    h.push('RCPT TO:<z@y>\r\n', 'DATA\r\n').clear()
    h.responder = slowQueue
    h.push('body\r\n.\r\nQUIT\r\n')
    h.submit({ type: 'lmtp-replies', replies: [r(250, 'x ok', '2.0.0'), r(452, 'z full', '4.2.2')] })
    assert.deepEqual(h.codes, [250, 452, 503])
    assert.deepEqual(h.errors, ['pipelined-after-data'])
  })

  it('runs a QUIT sent after BDAT LAST once the reply is written: a chunk has no terminator to disagree on', () => {
    const h = inTxn()
    h.responder = slowQueue
    h.push('BDAT 5 LAST\r\nhelloQUIT\r\n')
    assert.equal(h.out, '')
    h.submit(queued)
    assert.deepEqual(h.codes, [250, 221])
    assert.deepEqual(h.errors, [])
  })
})

describe('server engine: STARTTLS (RFC 3207)', () => {
  it('discards plaintext pipelined after STARTTLS and resets the session after the handshake', () => {
    const h = ready().push('STARTTLS\r\nMAIL FROM:<injected@x>\r\n')
    assert.deepEqual(h.codes, [220])
    assert.deepEqual(
      h.actions.filter((a) => a.type !== 'event').map((a) => a.type),
      ['write', 'starttls'],
    )
    assert.deepEqual(h.commands, ['STARTTLS'])
    h.push('RCPT TO:<more@x>\r\n')
    assert.equal(h.engine.buffered, 0, 'plaintext during the handshake is dropped')
    h.transport({ type: 'tls-established', tls: {} as never })
    h.push('MAIL FROM:<a@b>\r\n')
    assert.deepEqual(h.commands, ['STARTTLS'], 'the injected MAIL never ran')
    assert.deepEqual(h.codes, [220, 503], 'EHLO is needed again')
    h.clear().push('EHLO again\r\n')
    assert.doesNotMatch(h.out, /STARTTLS/)
  })

  it('closes when the handshake fails', () => {
    const h = ready()
      .push('STARTTLS\r\n')
      .transport({ type: 'tls-failed', error: new Error('bad hello') })
    assert.equal(h.closed, true)
    assert.equal((h.events.at(-1) as { error?: Error }).error?.message, 'bad hello')
  })

  // v3 #3718: RFC 3207 §4.2 discards all pre-TLS state, so AUTH happens inside TLS
  it('answers 530 to AUTH while AUTH waits for STARTTLS', () => {
    const reg = createExtensionRegistry([enhancedStatusCodes, starttls, auth((s) => (s.tls ? ['PLAIN'] : []))])
    const ehlo: Responder = (ev, h) =>
      ev.type === 'command' && ev.command.verb === 'EHLO'
        ? { type: 'reply', reply: r(250, ['test.local Hello', ...advertise(reg, plainSession)]) }
        : acceptAll(ev, h)
    const h = new Harness({ extensions: reg }, ehlo)
      .push('EHLO x\r\n')
      .clear()
      .push('AUTH PLAIN AGFAYg==\r\n', 'AUTH\r\n')
    assert.deepEqual(h.codes, [530, 530])
    assert.match(h.out, /^530 5\.7\.0 Must issue a STARTTLS command first\r\n/)
    assert.deepEqual(h.commands, [])
  })

  // v3 #3718: TLS must not inherit a login from the plaintext leg
  it('answers 503 to STARTTLS after AUTH and stays in plaintext', () => {
    const h = ready().push('AUTH PLAIN AGFAYg==\r\n', 'STARTTLS\r\n', 'MAIL FROM:<a@b>\r\n')
    assert.deepEqual(h.codes, [235, 503, 250])
    assert.match(h.out, /\r\n503 5\.5\.1 STARTTLS not permitted after AUTH\r\n/)
    assert.ok(!h.actions.some((a) => a.type === 'starttls'))
  })

  it('answers 503 to STARTTLS inside TLS, advertised or not, and stays in TLS', () => {
    for (const advertised of [false, true]) {
      const h = ready()
        .push('STARTTLS\r\n')
        .transport({ type: 'tls-established', tls: {} as never })
      h.tls = !advertised
      h.clear().push('EHLO again\r\n', 'STARTTLS\r\n', 'NOOP\r\n')
      assert.equal(/STARTTLS/.test(h.out.split('\r\n503')[0] as string), advertised)
      assert.deepEqual(h.codes, [250, 503, 250])
      assert.match(h.out, /\r\n503 5\.5\.1 TLS already active\r\n/)
      assert.ok(!h.actions.some((a) => a.type === 'starttls'))
    }
  })

  it('treats STARTTLS, AUTH and BDAT as unknown unless advertised', () => {
    const h = new Harness().push('HELO x\r\n', 'STARTTLS\r\n', 'AUTH PLAIN\r\n', 'BDAT 4 LAST\r\n')
    assert.deepEqual(h.commands, ['HELO', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN'])
  })
})

describe('server engine: AUTH framing', () => {
  it('runs a SASL exchange and never puts the secret in raw', () => {
    const h = ready().push('AUTH PLAIN\r\n')
    assert.deepEqual(h.codes, [334])
    h.push('AGFAYg==\r\n')
    assert.deepEqual(h.events.at(-1), { type: 'auth-response', response: 'AGFAYg==' })
    assert.deepEqual(h.codes, [334, 235])
    h.push('AUTH LOGIN\r\n', 'MAIL FROM:<a@b>\r\n', 'AUTH PLAIN\r\n')
    assert.deepEqual(h.codes, [334, 235, 503, 250, 503])
    const ir = ready().push('AUTH PLAIN AGFAYg==\r\n')
    const ev = ir.events.find((e) => e.type === 'command')
    assert.equal(ev?.type === 'command' && ev.raw, 'AUTH PLAIN ****')
  })

  it('refuses AUTH inside a transaction, including bare AUTH (#3669)', () => {
    assert.deepEqual(inTxn().push('AUTH PLAIN\r\n').codes, [503])
    assert.deepEqual(inTxn().push('AUTH\r\n').codes, [503])
    assert.deepEqual(inTxn().push('AUTH PLAIN bad extra\r\n').codes, [503])
  })

  it('refuses bare AUTH and repeat AUTH after a second EHLO with 503 (#3669)', () => {
    const h = ready().push('AUTH PLAIN\r\n', 'AGFAYg==\r\n')
    assert.deepEqual(h.codes, [334, 235])
    h.push('AUTH\r\n', 'AUTH PLAIN bad extra\r\n')
    assert.deepEqual(h.codes.slice(-2), [503, 503])
    // Even if a subsequent EHLO does not re-advertise AUTH, RFC 4954 §4 still requires 503
    h.responder = (ev) =>
      ev.type === 'command' && ev.command.verb === 'EHLO' ? { type: 'reply', reply: r(250, 'ok') } : null
    h.push('EHLO again\r\n')
    h.responder = null
    h.push('AUTH PLAIN\r\n', 'AUTH\r\n')
    assert.deepEqual(h.codes.slice(-2), [503, 503])
  })

  it('handles a client abort, a bare LF and an over-long line in the exchange', () => {
    const h = ready()
    h.responder = (ev) =>
      ev.type === 'auth-response'
        ? { type: 'reply', reply: r(501, 'cancelled', '5.0.0'), after: 'auth-continue' }
        : ev.type === 'command'
          ? { type: 'reply', reply: r(334, 'VXNlcm5hbWU6') }
          : null
    h.push('AUTH LOGIN\r\n', '*\r\n')
    assert.deepEqual(h.events.at(-1), { type: 'auth-response', response: '*' })
    h.responder = null
    h.push('NOOP\r\n')
    assert.equal(h.commands.at(-1), 'NOOP', 'back in command mode')
    const lf = ready().push('AUTH LOGIN\r\n', 'abc\n', 'NOOP\r\n')
    assert.deepEqual(lf.codes, [334, 500, 250])
    const long = ready().push('AUTH LOGIN\r\n', `${'A'.repeat(12300)}\r\n`, 'NOOP\r\n')
    assert.deepEqual(long.codes, [334, 500, 250])
    assert.match(long.out, /5.5.6/)
  })
})

describe('server engine: CHUNKING (RFC 3030)', () => {
  it('reads BDAT chunks by size, holding each reply until its chunk is read', () => {
    const h = inTxn().push('BDAT 5\r\nhel', 'lo')
    assert.deepEqual(h.codes, [250])
    h.push('BDAT 8 LAST\r\n world\r')
    assert.deepEqual(h.codes, [250])
    h.push('\nNOOP\r\n')
    assert.equal(h.body, 'hello world\r\n')
    assert.equal(h.ended, 1)
    assert.deepEqual(h.codes, [250, 250, 250], 'a command pipelined after BDAT LAST runs')
    assert.deepEqual(h.commands, ['BDAT', 'BDAT', 'NOOP'])
  })

  it('handles BDAT 0 LAST and pipelined chunks in one read', () => {
    const h = inTxn().push('BDAT 3\r\nabcBDAT 0 LAST\r\nRSET\r\n')
    assert.equal(h.body, 'abc')
    assert.deepEqual(h.codes, [250, 250, 250])
  })

  it('reads and discards a chunk sent without a transaction, then answers 503', () => {
    const h = ready().push('BDAT 6\r\nRSET', '\r\n', 'NOOP\r\n')
    assert.deepEqual(h.codes, [503, 250])
    assert.deepEqual(h.commands, ['NOOP'])
    const noRcpt = ready().push('MAIL FROM:<a@b>\r\n', 'BDAT 1 LAST\r\nx')
    assert.deepEqual(noRcpt.codes, [250, 503])
  })

  it('closes when the BDAT size cannot be read', () => {
    const h = inTxn().push('BDAT many\r\n')
    assert.deepEqual(h.codes, [501])
    assert.equal(h.closed, true)
    assert.deepEqual(h.errors, ['bdat-size'])
  })

  it('writes an early reply after the chunk and drops the rest of a refused chunk', () => {
    const h = inTxn()
    h.responder = (ev) => (ev.type === 'command' ? { type: 'reply', reply: r(552, 'no room', '5.3.4') } : null)
    h.push('BDAT 6\r\n', 'abc')
    assert.equal(h.out, '', 'reply held until the chunk is read')
    h.push('def')
    assert.deepEqual(h.codes, [552])
    assert.equal(h.body, '')
  })

  it('refuses DATA after BDAT and stops handing over data past maxMessageBytes', () => {
    const h = inTxn({ maxMessageBytes: 4 }).push('BDAT 3\r\nabc', 'BDAT 3\r\ndef', 'BDAT 1 LAST\r\ng')
    assert.equal(h.body, 'abc')
    assert.deepEqual(h.errors, ['message-too-large'])
    assert.equal(h.ended, 1)
    const d = inTxn().push('BDAT 1\r\nx', 'DATA\r\n')
    assert.deepEqual(d.codes, [250, 503])
  })
})

describe('server engine: LMTP (RFC 2033)', () => {
  it('needs LHLO, refuses HELO/EHLO, and sends one reply per accepted recipient', () => {
    const h = new Harness({ mode: 'lmtp' }).push('EHLO x\r\n', 'LHLO x\r\n')
    assert.deepEqual(h.codes, [500, 250])
    h.responder = null
    h.clear().push('MAIL FROM:<a@b>\r\n')
    h.submit({ type: 'reply', reply: r(250, 'ok') })
    h.push('RCPT TO:<x@y>\r\n').submit({ type: 'reply', reply: r(250, 'ok') })
    h.push('RCPT TO:<z@y>\r\n').submit({ type: 'reply', reply: r(550, 'no such user') })
    h.push('RCPT TO:<w@y>\r\n').submit({ type: 'reply', reply: r(250, 'ok') })
    h.push('DATA\r\n').submit({ type: 'reply', reply: r(354, 'go') })
    h.push('hi\r\n.\r\n')
    assert.throws(() => h.submit({ type: 'lmtp-replies', replies: [r(250, 'one')] }), /needs 2 replies/)
    h.submit({ type: 'lmtp-replies', replies: [r(250, 'x ok'), r(452, 'w full')] })
    assert.deepEqual(h.codes.slice(-2), [250, 452])
    assert.throws(() => h.submit({ type: 'lmtp-replies', replies: [] }), /only valid after end of data/)
  })

  it('repeats a single reply for every recipient, after DATA and after BDAT LAST', () => {
    const h = new Harness({ mode: 'lmtp' }).push(
      'LHLO x\r\n',
      'MAIL FROM:<a@b>\r\n',
      'RCPT TO:<x@y>\r\n',
      'RCPT TO:<z@y>\r\n',
    )
    h.responder = null
    h.push('DATA\r\n').submit({ type: 'reply', reply: r(354, 'go') })
    h.clear()
      .push('.\r\n')
      .submit({ type: 'reply', reply: r(451, 'later') })
    assert.deepEqual(h.codes, [451, 451])
    const b = new Harness({ mode: 'lmtp' }).push(
      'LHLO x\r\n',
      'MAIL FROM:<a@b>\r\n',
      'RCPT TO:<x@y>\r\n',
      'RCPT TO:<z@y>\r\n',
    )
    b.responder = null
    b.clear()
      .push('BDAT 1 LAST\r\nx')
      .submit({ type: 'reply', reply: r(250, 'ok') })
    assert.deepEqual(b.codes, [250, 250])
    const l = new Harness({ mode: 'lmtp' }).push('LHLO x\r\n', 'MAIL FROM:<a@b>\r\n', 'RCPT TO:<x@y>\r\n')
    l.responder = null
    l.clear()
      .push('BDAT 1 LAST\r\nx')
      .submit({ type: 'lmtp-replies', replies: [r(250, 'ok')] })
    assert.deepEqual(l.codes, [250])
  })

  it('treats LHLO as unknown in SMTP mode', () => {
    assert.deepEqual(new Harness().push('LHLO x\r\n').commands, ['UNKNOWN'])
  })
})

describe('server engine: options', () => {
  it('works with a registry without PIPELINING or ENHANCEDSTATUSCODES', () => {
    const extensions = createExtensionRegistry([pipelining])
    const h = new Harness({ extensions }, null).push('EHLO x\r\n')
    h.submit({ type: 'reply', reply: r(250, ['hi', 'PIPELINING', 'SIZE 100', 'XCLIENT NAME']) })
    h.push('MAIL FROM:<a@b> FOO=1\r\n')
    assert.deepEqual(h.codes, [250, 555])
    assert.match(h.out, /555 Unsupported/, 'no enhanced code when not advertised')
  })

  it('sends no enhanced codes after HELO or before any HELO when the server lacks the extension', () => {
    const h = new Harness({ extensions: createExtensionRegistry([pipelining]) })
    h.push('NOOP\r\n', 'HELO c\r\n', 'MAIL FROM:<a@b>\r\n')
    assert.deepEqual(lines(h), ['250 OK', '250 test.local Hello', '250 Sender OK'])
  })

  it('reindexes param rules on extensions-changed and skips duplicate param names', () => {
    const extensions = createExtensionRegistry([pipelining])
    const h = new Harness({ extensions }, null).push('EHLO x\r\n')
    h.submit({ type: 'reply', reply: r(250, ['hi', 'PIPELINING', 'CUSTOM', 'CUSTOM2']) })
    extensions.register({
      name: 'CUSTOM',
      advertise: () => '',
      params: [{ name: 'FOO', on: 'MAIL', validate: (v) => (v === 'ok' ? null : 'bad') }],
    })
    extensions.register({
      name: 'CUSTOM2',
      advertise: () => '',
      params: [{ name: 'FOO', on: 'MAIL', validate: () => 'shadowed' }],
    })
    h.submit({ type: 'extensions-changed' })
    h.clear().push('MAIL FROM:<a@b> FOO=ok\r\n')
    assert.deepEqual(h.commands, ['MAIL'])
  })
})
