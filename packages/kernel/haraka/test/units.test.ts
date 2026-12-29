import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import dgram from 'node:dgram'
import { EventEmitter } from 'node:events'
import { Resolver } from 'node:dns/promises'
import { PassThrough, Writable } from 'node:stream'
import { describe, it } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { Transaction } from '#v3'
import { waitFor } from '@haraka/testing'
import { accept, createLogger, disconnect, type HeaderField, reject, reply, tempfail, textSink } from '#core'
import * as constants from '@haraka/constants'
import { adminCoreRoutes, adminMount } from '../src/admin.ts'
import { readListeners, readMe, readServices, workerCount } from '../src/config.ts'
import { layeredCertStore } from '../src/cert-stores.ts'
import { systemResolver } from '../src/dns.ts'
import { createHookTable, targetContext } from '../src/hook-table.ts'
import { matchMount } from '../src/http.ts'
import { LegacyHeader, LegacyMessageStream } from '../src/legacy/compat.ts'
import { legacyVerdicts } from '../src/legacy/plugins.ts'
import { Registry } from '../src/metrics.ts'
import { jsonNotes } from '../src/queue-default.ts'
import { MessageBody } from '../src/smtp/body.ts'
import { Headers, unfold } from '../src/smtp/headers.ts'
import { mapReply } from '../src/smtp/replies.ts'

const C = constants as unknown as Record<string, number>
const text = async (s: ReadableStream<Uint8Array>) => {
  const parts: Uint8Array[] = []
  for await (const c of s) parts.push(c)
  return Buffer.concat(parts).toString('latin1')
}
const bodyOf = (...chunks: string[]) => {
  const b = new MessageBody()
  for (const c of chunks) b.push(Buffer.from(c))
  b.end()
  return b
}

describe('headers', () => {
  it('parses folded fields, unfolds, decodes and edits with change records', () => {
    const changes: string[] = []
    const h = Headers.parse(
      ' orphan\r\nSubject: =?UTF-8?B?aMOp?=\r\n  folded\r\nX-A: 1\r\nnot a header\r\nX-a: 2',
      (c) => changes.push(`${c.op}:${c.field.name}:${c.index}`),
    )
    assert.deepEqual(h.get('subject'), ['=?UTF-8?B?aMOp?=  folded'])
    assert.deepEqual(h.decoded('Subject'), ['hé  folded'])
    assert.deepEqual(h.get('x-a'), ['1', '2'])
    assert.equal(h.first('nope'), undefined)
    assert.equal(h.has('X-A'), true)
    h.prepend('Received', 'from x')
    h.add('X-End', 'e')
    assert.equal(h.remove('x-a', '2'), 1)
    assert.equal(h.remove('x-a', /1/), 1)
    assert.equal(h.remove('x-none'), 0)
    assert.deepEqual(changes, ['add:Received:0', 'add:X-End:4', 'remove:X-a:3', 'remove:X-A:2'])
    assert.equal(
      h.render().toString(),
      'Received: from x\r\n orphan\r\nSubject: =?UTF-8?B?aMOp?=\r\n  folded\r\nnot a header\r\nX-End: e\r\n\r\n',
    )
    assert.equal(h.size, h.render().length)
    assert.equal(unfold(' a\r\n b '), 'a b')
    assert.equal(new Headers().first('x'), undefined)
  })

  it('add, prepend and insert refuse a value that would not stay one field; folding is kept', () => {
    const h = Headers.parse('A: 1')
    const unsafe = (e: { code?: string }) => e.code === 'UNSAFE_VALUE'
    for (const edit of [
      () => h.add('X-Spam', 'yes\r\nBcc: victim@example.com'),
      () => h.prepend('Received', 'from x\n\r\nInjected: body'),
      () => h.insert(0, 'X-A', 'a\rb'),
      () => h.add('X-A', 'a\0'),
      () => h.add('Bad Name', 'v'),
      () => h.add('X-A:B', 'v'),
    ]) {
      assert.throws(edit, unsafe)
    }
    h.add('X-Folded', 'a\r\n\tb')
    h.prepend('X-Lf', 'a\n b')
    assert.equal(h.render().toString(), 'X-Lf: a\r\n b\r\nA: 1\r\nX-Folded: a\r\n\tb\r\n\r\n')
  })

  it('replaces the list in one pass, keeping fields, unparsed lines and the change log in step', () => {
    const changes: string[] = []
    const h = Headers.parse('A: 1\r\nnot a header\r\nB: 2\r\nC: 3\r\ntrailing junk', (c) =>
      changes.push(`${c.op}:${c.field.name}:${c.index}`),
    )
    const [a, , c] = h.fields() as HeaderField[]
    h.replace([a as HeaderField, { name: 'X', raw: ' x' }, c as HeaderField, { name: 'D', raw: ' d' }])
    assert.equal(h.render().toString(), 'A: 1\r\nX: x\r\nnot a header\r\nC: 3\r\ntrailing junk\r\nD: d\r\n\r\n')
    assert.deepEqual(changes, ['remove:B:1', 'add:X:1', 'add:D:3'])
    assert.equal(h.fields()[0], a)
    assert.throws(() => h.replace([...h.fields(), { name: 'Bad Name', raw: ' v' }]), { code: 'UNSAFE_VALUE' })
    const quiet = Headers.parse('A: 1')
    quiet.replace([])
    assert.equal(quiet.render().toString(), '\r\n')
  })

  it('renames matching fields in place, keeping folds, unparsed lines, bytes not UTF-8 and the change log', () => {
    const changes: string[] = []
    const block = Buffer.from('A: 1\r\nnot a header\r\nx-a:  ours;\r\n\tcaf\xe9\r\nX-A: theirs\r\nX-A: ours', 'latin1')
    const h = Headers.parse(block, (c) => changes.push(`${c.op}:${c.field.name}:${c.index}`))
    assert.equal(
      h.rename('X-A', 'Original-X-A', (v) => v.startsWith('ours')),
      2,
    )
    assert.equal(
      h.render().toString('latin1'),
      'A: 1\r\nnot a header\r\nOriginal-X-A:  ours;\r\n\tcaf\xe9\r\nX-A: theirs\r\nOriginal-X-A: ours\r\n\r\n',
    )
    assert.equal(h.size, h.render().length)
    assert.deepEqual(changes, ['remove:x-a:1', 'add:Original-X-A:1', 'remove:X-A:3', 'add:Original-X-A:3'])
    assert.deepEqual(h.get('original-x-a'), ['ours;\tcaf\ufffd', 'ours'])
    assert.equal(
      Headers.parse('A: 1').rename('B', 'C', () => true),
      0,
    )
  })

  it('inserts at a position, clamped to the block', () => {
    const changes: string[] = []
    const h = Headers.parse('A: 1\r\nB: 2', (c) => changes.push(`${c.op}:${c.field.name}:${c.index}`))
    h.insert(1, 'Mid', 'm')
    h.insert(99, 'End', 'e')
    h.insert(-1, 'Top', 't')
    assert.equal(h.render().toString(), 'Top: t\r\nA: 1\r\nMid: m\r\nB: 2\r\nEnd: e\r\n\r\n')
    assert.deepEqual(changes, ['add:Mid:1', 'add:End:3', 'add:Top:0'])
  })
})

describe('message body', () => {
  it('keeps header bytes that are not UTF-8 as received around edits (a DKIM signature covers them)', async () => {
    const subject = Buffer.from('Subject: caf\xe9\r\n f\xfcr\r\n', 'latin1')
    const b = new MessageBody()
    b.push(Buffer.concat([subject, Buffer.from('X-Gone: 1\r\nTo: jörg@b.test\r\n\r\nbody\r\n')]))
    b.end()
    b.headers.prepend('Received', 'from x')
    b.headers.remove('X-Gone')
    const expected = Buffer.concat([
      Buffer.from('Received: from x\r\n'),
      subject,
      Buffer.from('To: jörg@b.test\r\n\r\nbody\r\n'),
    ])
    assert.deepEqual(Buffer.from(await b.bytes()), expected)
    assert.equal(b.headers.size, expected.length - 'body\r\n'.length)
    assert.equal(b.headers.first('to'), 'jörg@b.test')
    assert.equal(b.headers.first('subject'), 'caf\ufffd f\ufffdr')
  })

  it('passes lines that are not fields through where they were, also around edits', async () => {
    const head = 'From a@b.test Thu Dec 11 10:00:00 2026\r\nFrom: a@b\r\nSubject: x\r\nThis line has no colon\r\n'
    const b = bodyOf(`${head} folded on it\r\nX-After: yes\r\n\r\nbody\r\n`)
    b.headers.prepend('Received', 'from x')
    assert.equal(await text(b.stream()), `Received: from x\r\n${head} folded on it\r\nX-After: yes\r\n\r\nbody\r\n`)
    assert.deepEqual(
      b.headers.fields().map((f) => f.name),
      ['Received', 'From', 'Subject', 'X-After'],
    )
    b.headers.remove('X-After')
    b.headers.add('X-End', 'e')
    b.headers.remove('X-End')
    b.headers.insert(9, 'X-End', 'e')
    const expected = `Received: from x\r\n${head} folded on it\r\nX-End: e\r\n\r\n`
    assert.equal(await text(b.stream()), `${expected}body\r\n`)
    assert.equal(b.headers.size, expected.length)

    const latin1 = Buffer.from('No colon, caf\xe9\r\nX: 1\r\n\r\nb', 'latin1')
    const l = new MessageBody()
    l.push(latin1)
    l.end()
    l.headers.add('X-New', 'y')
    const out = Buffer.concat([latin1.subarray(0, -3), Buffer.from('X-New: y\r\n\r\nb')])
    assert.deepEqual(Buffer.from(await l.bytes()), out)
    assert.equal(l.headers.size, out.length - 1)
  })

  it('finds the header block across chunks and streams every option', async () => {
    const b = bodyOf('Subject: a\r', '\n\r\n.line\r\nsecond\r', '\nlast')
    assert.equal(b.headersParsed, true)
    assert.equal(b.complete, true)
    assert.equal(b.spooled, false)
    assert.equal(b.headers.first('subject'), 'a')
    b.headers.add('X-New', 'y')
    assert.equal(await text(b.stream()), 'Subject: a\r\nX-New: y\r\n\r\n.line\r\nsecond\r\nlast')
    assert.equal(await text(b.stream({ edited: false })), 'Subject: a\r\n\r\n.line\r\nsecond\r\nlast')
    assert.equal(await text(b.stream({ edited: false, skipHeaders: true })), '.line\r\nsecond\r\nlast')
    assert.equal(await text(b.stream({ skipHeaders: true, lineEndings: 'lf' })), '.line\nsecond\nlast')
    assert.equal(
      await text(b.stream({ skipHeaders: true, dotStuffed: true, endingDot: true })),
      '..line\r\nsecond\r\nlast\r\n.\r\n',
    )
    assert.equal(await text(b.stream({ skipHeaders: true, endingDot: true })), '.line\r\nsecond\r\nlast\r\n.\r\n')
    assert.equal(Buffer.from(await b.bytes({ skipHeaders: true, lineEndings: 'lf' })).toString(), '.line\nsecond\nlast')
    assert.equal(Buffer.from(await b.bytes({ edited: false })).toString(), 'Subject: a\r\n\r\n.line\r\nsecond\r\nlast')
    assert.equal(Buffer.from(await b.bytes({ edited: false, skipHeaders: true })).toString(), '.line\r\nsecond\r\nlast')
    assert.equal(Buffer.from(await bodyOf().bytes()).toString(), '\r\n')
    const tree = await b.mime()
    assert.equal(tree, await b.mime())
    assert.ok(tree.root)
    b.replaceBody(Buffer.from('new body\r\n'))
    assert.equal(await text(b.stream()), 'Subject: a\r\nX-New: y\r\n\r\nnew body\r\n')
    assert.equal(await text(b.stream({ edited: false })), 'Subject: a\r\n\r\nnew body\r\n')
    assert.equal(b.size, 'Subject: a\r\n\r\nnew body\r\n'.length)
    assert.notEqual(await b.mime(), tree)
  })

  // Bodies from BDAT keep bare CRs; a plugin piping one onto an SMTP socket must not send <CR>.<CRLF> unstuffed (#3682)
  it('ends a line at a bare CR when dot-stuffing, as the SMTP client does', async () => {
    const b = bodyOf('\r\na\r.\r\nMAIL FROM:<f@x>\r\n.\r\r\nb\r')
    assert.equal(
      await text(b.stream({ skipHeaders: true, dotStuffed: true, endingDot: true })),
      'a\r\n..\r\nMAIL FROM:<f@x>\r\n..\r\n\r\nb\r\n.\r\n',
    )
    assert.equal(
      await text(b.stream({ skipHeaders: true, dotStuffed: true, lineEndings: 'lf' })),
      'a\n..\nMAIL FROM:<f@x>\n..\n\nb\n',
    )
    assert.equal(await text(b.stream({ skipHeaders: true, lineEndings: 'lf' })), 'a\r.\nMAIL FROM:<f@x>\n.\r\nb\r')
  })

  // GHSA-55c8-h7h9-mw83: a next hop that drops NULs would read <NUL>.<CRLF> as the end of DATA
  it('dot-stuffs a line that starts with NUL', async () => {
    const b = bodyOf('\r\na\r\n\0.\r\nMAIL FROM:<f@x>\r\n')
    assert.equal(
      await text(b.stream({ skipHeaders: true, dotStuffed: true, endingDot: true })),
      'a\r\n.\0.\r\nMAIL FROM:<f@x>\r\n.\r\n',
    )
  })

  it('accepts \r\r\n and \r\r\r\n as header/body separator (sSMTP / PHP 8 mail(), #3649)', async () => {
    for (const sep of ['\r\r\n', '\r\r\r\n']) {
      const b = bodyOf('Subject: test\r\nTo: a@b.com\r\n', sep, 'Para one.\r\r\n')
      assert.equal(b.headersParsed, true)
      assert.equal(b.headers.first('subject'), 'test')
      assert.equal(b.headers.fields().length, 2)
      b.headers.add('X-Added', 'yes')
      assert.equal(await text(b.stream()), 'Subject: test\r\nTo: a@b.com\r\nX-Added: yes\r\n\r\nPara one.\r\r\n')
    }
    // The CRs of a blank line may arrive in separate chunks
    const split = bodyOf('Subject: test\r\n\r', '\r', '\nbody')
    assert.equal(split.headers.fields().length, 1)
    assert.equal(await text(split.stream({ skipHeaders: true })), 'body')
    // Leading CRLF with extra CR ends empty headers
    const lead = bodyOf('\r\r\nbody\r\n')
    assert.equal(lead.headersParsed, true)
    assert.equal(lead.headers.fields().length, 0)
    assert.equal(await text(lead.stream({ skipHeaders: true })), 'body\r\n')
    // Whitespace-only line or lone CR is NOT a separator
    const ws = bodyOf('Subject: test\r\n \r\nTo: a@b.com\r\n\r\nbody')
    assert.equal(ws.headers.fields().length, 2)
  })

  it('handles a message with no body, no headers, a bare CR and an ending newline', async () => {
    const none = bodyOf('\r\nonly body\r\n')
    assert.equal(none.headers.fields().length, 0)
    assert.equal(await text(none.stream({ endingDot: true })), '\r\nonly body\r\n.\r\n')
    const all = bodyOf('X: 1\r\n')
    assert.equal(all.headers.first('x'), '1')
    const cr = bodyOf('\r\na\rb\r')
    assert.equal(await text(cr.stream({ skipHeaders: true, lineEndings: 'lf', endingDot: true })), 'a\rb\r\n.\n')
    const empty = new MessageBody()
    empty.push(new Uint8Array(0))
    empty.end()
    assert.equal(empty.size, 0)
    const bare = bodyOf('\r\na\nb')
    assert.equal(await text(bare.stream({ skipHeaders: true, lineEndings: 'lf' })), 'a\nb')
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(bare.bytes({}, ac.signal))
    const headOnly = bodyOf('X: 1\r\n\r\n')
    assert.equal(await text(headOnly.stream({ skipHeaders: true, dotStuffed: true })), '')
    const lf = bodyOf('\r\nx\r\n')
    assert.equal(await text(lf.stream({ skipHeaders: true, lineEndings: 'lf', endingDot: true })), 'x\n.\n')
  })

  it('finds the blank line one byte at a time, and scans a long header block in linear time', async () => {
    const bytes = bodyOf(...'\r\nb'.split(''))
    assert.equal(await text(bytes.stream({ skipHeaders: true })), 'b')
    const split = bodyOf(...'A: 1\r\n\r\nb'.split(''))
    assert.equal(split.headers.first('a'), '1')
    assert.equal(await text(split.stream({ skipHeaders: true })), 'b')
    // quadratic before: every chunk re-read the whole head (about 8 GB of copying for this one)
    const long = new MessageBody()
    const line = Buffer.from(`X-Long: ${'x'.repeat(54)}\r\n`)
    for (let i = 0; i < (1 << 20) / 64; i++) long.push(line)
    long.push(Buffer.from('\r\nbody'))
    long.end()
    assert.equal(long.headers.get('x-long').length, (1 << 20) / 64)
    // no blank line in the first MiB: its lines are the header block, the rest is body (v3 end_data)
    const past = new MessageBody()
    for (let i = 0; i < (1 << 20) / 64 + 1; i++) past.push(line)
    past.push(Buffer.from('\r\nbody'))
    past.end()
    assert.equal(past.headers.get('x-long').length, (1 << 20) / 64)
    assert.equal(await text(past.stream({ skipHeaders: true, edited: false })), `${line}\r\nbody`)
  })
})

describe('reply mapping (00 §3.2.2)', () => {
  const legacy = (hook: string, retval: number, msg?: unknown) => {
    const d = { action: 'reject', code: 550, enhanced: '5.7.1', text: 'x' } as const
    legacyVerdicts.set(d, { hook, retval, msg, plugin: null, method: null })
    return d
  }
  it('legacy verdicts use the v3 table, DSN objects override code and status', () => {
    assert.deepEqual(mapReply('rcpt', legacy('rcpt', C.deny as number), { rcpt: '<a@b>' }).reply, {
      code: 550,
      enhanced: '5.7.1',
      lines: ['<a@b> denied'],
    })
    const dsn = mapReply(
      'mail',
      legacy('mail', C.deny as number, { code: 553, cls: 5, sub: 1, det: 8, msg: 'bad sender' }),
    )
    assert.deepEqual(dsn.reply, { code: 553, enhanced: '5.1.8', lines: ['bad sender'] })
    const plain = mapReply('mail', legacy('mail', C.denysoft as number, { code: 451, reply: 'later' }))
    assert.deepEqual(plain.reply, { code: 451, lines: ['later'] })
    assert.equal(mapReply('mail', legacy('mail', C.denydisconnect as number, ['a', 'b'])).close, true)
    assert.deepEqual(mapReply('mail', legacy('mail', 12345)).reply?.code, 250)
    assert.deepEqual(mapReply('mail', legacy('mail', C.deny as number, { not: 'dsn' })).reply?.lines, [
      '{sender} denied',
    ])
  })
  it('native decisions carry their own codes', () => {
    assert.deepEqual(mapReply('mail', accept('fine')).reply, { code: 250, enhanced: '2.1.0', lines: ['fine'] })
    assert.deepEqual(mapReply('connect', accept()).reply, { code: 220, lines: [''] })
    assert.deepEqual(mapReply('rcpt', accept()).effects, ['next-phase'])
    assert.deepEqual(mapReply('mail', reject(550, '5.7.1', 'a\nb', { disconnect: true })), {
      reply: { code: 550, enhanced: '5.7.1', lines: ['a', 'b'] },
      effects: ['reset-transaction'],
      close: true,
    })
    assert.equal(mapReply('rcpt', tempfail(450, '4.1.1', ['x'])).reply?.code, 450)
    assert.deepEqual(mapReply('mail', disconnect()).reply, {
      code: 421,
      enhanced: '4.3.2',
      lines: ['Service closing transmission channel'],
    })
    assert.deepEqual(mapReply('mail', disconnect(421, '4.7.0', 'x')).reply?.lines, ['x'])
    assert.equal(mapReply('unrecognized_command', reply(250, undefined, 'ok', { disconnect: true })).close, true)
    for (const action of ['discard', 'continue'] as const) assert.equal(mapReply('mail', { action }).reply?.code, 250)
    assert.equal(mapReply('mail', { action: 'quarantine', reason: 'r' }).reply?.code, 250)
  })
})

/** The parts of haraka-email-message's `Header` the compat view is held to. */
interface V3Header {
  parse(lines: string[]): void
  get(key: string): string
  get_all(key: string): string[]
  get_decoded(key: string): string
  headers: Record<string, string[]>
  headers_decoded: Record<string, string[]>
  add(key: string, value: string): void
  add_end(key: string, value: string): void
  remove(key: string): void
  lines(): string[]
  toString(): string
}

describe('legacy header and message_stream views', () => {
  it('reads and edits the v4 header list in v3 shapes', () => {
    const h = Headers.parse('Subject: =?UTF-8?B?aMOp?=\r\nTo: a\r\nTo: b')
    const v3 = new LegacyHeader(() => h)
    assert.equal(v3.get('subject'), '=?UTF-8?B?aMOp?=\n')
    assert.equal(v3.get_decoded('Subject'), 'hé')
    assert.deepEqual(v3.get_all('to'), ['a\n', 'b\n'])
    assert.equal(v3.get('none'), '')
    assert.deepEqual(v3.get_all('none'), [])
    assert.deepEqual(v3.headers_decoded.subject, ['hé'])
    v3.add('X-Top', 'one\ntwo')
    v3.add_end('X-End', 'e')
    v3.remove('to')
    assert.deepEqual(
      v3.header_list,
      ['X-Top: one\r\n two\n', 'Subject: =?UTF-8?B?aMOp?=\n', 'X-End: e\n'].map((l) => l.replace('\r\n', '\n')),
    )
    assert.match(v3.toString(), /^X-Top: one/)
    // v3 plugins put results text in headers: every line break becomes a fold, so a value stays one field
    v3.add_end('X-Bare-Cr', 'a\rInjected: 1\r\nB: 2')
    assert.deepEqual(h.get('x-bare-cr'), ['a Injected: 1 B: 2'])
    assert.deepEqual(h.get('injected'), [])
  })

  // v3 Header: `get`/`headers` keep the fold as `\n` + WSP (a plugin `.trim()`s it), `get_decoded`/`headers_decoded`
  // have the line breaks removed; a fold may start right after the colon (`\s*` in parse)
  it('reads folded fields as v3 Header did', () => {
    const v3 = new LegacyHeader(() =>
      Headers.parse('Subject: folded one\r\n two\r\n\tthree\r\nX-Empty-Fold:\r\n foo\r\nX-Trail: v  \r\n'),
    )
    assert.equal(v3.get('subject'), 'folded one\n two\n\tthree\n')
    assert.deepEqual(v3.get_all('x-empty-fold'), ['foo\n'])
    assert.equal(v3.get('x-trail'), 'v  \n')
    assert.deepEqual(
      { ...v3.headers },
      {
        subject: ['folded one\n two\n\tthree\n'],
        'x-empty-fold': ['foo\n'],
        'x-trail': ['v  \n'],
      },
    )
    assert.equal(v3.get_decoded('Subject'), 'folded one two\tthree')
    assert.deepEqual(
      { ...v3.headers_decoded },
      {
        subject: ['folded one two\tthree'],
        'x-empty-fold': ['foo'],
        'x-trail': ['v  '],
      },
    )
  })

  // v3 Header.decode_header appends each RFC 2231 parameter, decoded (haraka-email-message test/lib/header.js, body.js)
  it('appends decoded RFC 2231 parameters to decoded values, as v3 Header did', () => {
    const cases: readonly (readonly [string, string])[] = [
      [
        "Content-Disposition: inline; filename*0*=UTF-8''%C3%A9t%C3%A9; filename*1*=.txt",
        `inline; filename*0*=UTF-8''%C3%A9t%C3%A9; filename*1*=.txt filename="été.txt";`,
      ],
      [
        "Content-Disposition: attachment;\n filename*0*=utf-8''%E8%AC%9B%E6%BC%94%E4%BC%9A%E6;\n filename*1*=%A1%88%E5%86%85%E6%9B%B8%EF%BC%86%E7%94%B3%E8%BE%BC%E6%9B%B8;\n filename*2*=%E6%94%B9%2Etxt",
        'attachment; filename*0*=utf-8\'\'%E8%AC%9B%E6%BC%94%E4%BC%9A%E6; filename*1*=%A1%88%E5%86%85%E6%9B%B8%EF%BC%86%E7%94%B3%E8%BE%BC%E6%9B%B8; filename*2*=%E6%94%B9%2Etxt filename="講演会案内書＆申込書改.txt";',
      ],
      [
        "Content-Type: application/x-stuff; title*=us-ascii'en-us'This%20is%20it",
        `application/x-stuff; title*=us-ascii'en-us'This%20is%20it title="This is it";`,
      ],
      [
        'Content-Disposition: attachment; filename*=%E8%AC%9B%E6%BC',
        'attachment; filename*=%E8%AC%9B%E6%BC filename="%E8%AC%9B%E6%BC";',
      ],
      [
        'Content-Type: text/plain; charset=UTF-8; format=flowed;\n URL*0="ftp://"\n URL*1="cs.utk.edu/pub/moore/bulk-mailer/bulk-mailer.tar"\n title*=us-ascii\'en-us\'This%20is%20%2A%2A%2Afun%2A%2A%2A',
        'text/plain; charset=UTF-8; format=flowed; URL*0="ftp://" URL*1="cs.utk.edu/pub/moore/bulk-mailer/bulk-mailer.tar" title*=us-ascii\'en-us\'This%20is%20%2A%2A%2Afun%2A%2A%2A URL="ftp://cs.utk.edu/pub/moore/bulk-mailer/bulk-mailer.tar"; title="This is ***fun***";',
      ],
      [
        "Content-Type: text/html; charset=UTF-8;\n title*0*=us-ascii'en'This%20is%20even%20more%20\n title*1*=%2A%2A%2Afun%2A%2A%2A%20\n title*2=\"isn't it!\"",
        `text/html; charset=UTF-8; title*0*=us-ascii'en'This%20is%20even%20more%20 title*1*=%2A%2A%2Afun%2A%2A%2A%20 title*2="isn't it!" title="This is even more ***fun*** isn't it!";`,
      ],
      [
        'Content-Disposition: inline; \n  filename*0="marketron_lbasubmission_FTA Cricket Brentwood 3006445\n Jackso"; filename*1="n TN_08282017.xlsx"',
        'inline;   filename*0="marketron_lbasubmission_FTA Cricket Brentwood 3006445 Jackso"; filename*1="n TN_08282017.xlsx" filename="marketron_lbasubmission_FTA Cricket Brentwood 3006445 Jackson TN_08282017.xlsx";',
      ],
      [
        "X-Lang: a; t*0*=utf-8'en'one; t*1*=utf-8'de'two; t*2*=three",
        `a; t*0*=utf-8'en'one; t*1*=utf-8'de'two; t*2*=three t="one";`,
      ],
      [
        'X-Grammar: x*="a\\"b"; y*=a;b; z*="open; lone*; w*0*',
        'x*="a\\"b"; y*=a;b; z*="open; lone*; w*0* x="a\\"b"; y="a;b"; z=""open";',
      ],
      ['Content-Type: multipart/mixed; boundary=abc; charset=utf-8', 'multipart/mixed; boundary=abc; charset=utf-8'],
      ["X-Charset: a; t*=x-unknown''abc", `a; t*=x-unknown''abc t="abc";`],
    ]
    for (const [line, expected] of cases) {
      const name = line.slice(0, line.indexOf(':')).toLowerCase()
      const view = new LegacyHeader(() => Headers.parse(line.replace(/\n/g, '\r\n')))
      const v3Header = new Transaction().header as V3Header
      v3Header.parse([`${line}\n`])
      assert.equal(view.get_decoded(name), expected, name)
      assert.equal(view.get_decoded(name), v3Header.get_decoded(name), `v3 ${name}`)
    }
  })

  // GHSA-6f4j-gpc2-6p2g: v3's regex parse of RFC 2231 parameters was quadratic; the scan must stay linear
  it('decodes RFC 2231 parameters in linear time', () => {
    // the fastest of three runs: a GC pause or a busy CI machine slows one run, a quadratic scan slows them all
    const timeFor = (value: string) => {
      let best = Infinity
      for (let run = 0; run < 3; run++) {
        const view = new LegacyHeader(
          () => new Headers([{ name: 'Content-Disposition', raw: ` attachment; ${value}` }]),
        )
        const started = process.hrtime.bigint()
        view.get_decoded('content-disposition')
        best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6)
      }
      return best
    }
    const builds = [
      (n: number) => `x*=y; ${'a'.repeat(n)}*`,
      (n: number) => 'x*=y; '.repeat(Math.floor(n / 6)),
      (n: number) => `x*=${'a'.repeat(n)}`,
      (n: number) => Array.from({ length: Math.floor(n / 8) }, (_, i) => `f*${i}=a`).join('; '),
    ]
    for (const build of builds) {
      timeFor(build(10_000))
      const small = timeFor(build(100_000))
      const large = timeFor(build(800_000))
      // 8x the input: linear code measures 8-20x here (Map growth and GC on ~100k parameters), a quadratic scan 64x
      assert.ok(large < Math.max(small * 40, 100), `1x=${small.toFixed(1)}ms 8x=${large.toFixed(1)}ms`)
    }
  })

  it('reads one field without converting or decoding the others', () => {
    let reads = 0
    const field = (name: string, raw: string) => ({
      name,
      get raw() {
        reads++
        return raw
      },
    })
    const fields = [field('Subject', ' hi')]
    for (let i = 0; i < 1000; i++) fields.push(field('X-Word', ' =?UTF-8?B?aMOp?='))
    const v3 = new LegacyHeader(() => new Headers(fields))
    assert.equal(v3.get('subject'), 'hi\n')
    assert.deepEqual(v3.get_all('subject'), ['hi\n'])
    assert.equal(v3.get_decoded('subject'), 'hi')
    // one value read per lookup: the other fields are matched by name only
    assert.equal(reads, 3)
    assert.equal(v3.get_decoded('x-word').split('\n').length, 1000)
  })

  // v3 Header.add (trimNewlines, foldContinuations): the folds a plugin gives stay folds in the message as written,
  // trailing line breaks go, a line break that is not a fold becomes one, so the value stays one field
  it('keeps the folds of a header a v3 plugin adds, as v3 Header.add did', () => {
    const h = Headers.parse('Subject: folded one\r\n two\r\nX-Edit-Me: old\r\n')
    const v3 = new LegacyHeader(() => h)
    v3.remove('X-Edit-Me')
    v3.add_end('X-Edit-Me', v3.get('Subject'))
    v3.add_end('X-Tab-Fold', 'edited one\r\n edited two\r\n\tthree\r\n')
    v3.add('X-Bare', 'one\ntwo\r\n')
    v3.add_end('X-Cr', 'a\rb\n\nc')
    assert.deepEqual(v3.get_all('x-edit-me'), ['folded one\n two\n'])
    assert.deepEqual(v3.get_all('x-tab-fold'), ['edited one\n edited two\n\tthree\n'])
    assert.deepEqual(v3.get_all('x-cr'), ['a\n b\n \n c\n'])
    assert.deepEqual(v3.lines(), [
      'X-Bare: one\n two\n',
      'Subject: folded one\n two\n',
      'X-Edit-Me: folded one\n two\n',
      'X-Tab-Fold: edited one\n edited two\n\tthree\n',
      'X-Cr: a\n b\n \n c\n',
    ])
    assert.equal(
      h.render().toString(),
      'X-Bare: one\r\n two\r\nSubject: folded one\r\n two\r\nX-Edit-Me: folded one\r\n two\r\n' +
        'X-Tab-Fold: edited one\r\n edited two\r\n\tthree\r\nX-Cr: a\r\n b\r\n \r\n c\r\n\r\n',
    )
  })

  it('matches the v3 Header for the same lines and edits', () => {
    const lines = [
      'Subject: folded one\n two\n\tthree\n',
      'X-Empty-Fold:\n foo\n',
      'X-Enc: =?UTF-8?B?aMOp?=\n  folded\n',
      'X-Trail: v  \n',
      'X-Multi: a\n  \n  b\n',
      'Received: from a\n by b\n',
    ]
    const v3Header = new Transaction().header as V3Header
    v3Header.parse(lines)
    const h = Headers.parse(lines.join(''))
    const view = new LegacyHeader(() => h)
    for (const key of ['subject', 'x-empty-fold', 'x-enc', 'x-trail', 'x-multi', 'received', 'none']) {
      assert.equal(view.get(key), v3Header.get(key), `get ${key}`)
      assert.deepEqual(view.get_all(key), v3Header.get_all(key), `get_all ${key}`)
      assert.equal(view.get_decoded(key), v3Header.get_decoded(key), `get_decoded ${key}`)
    }
    assert.deepEqual({ ...view.headers }, { ...v3Header.headers })
    assert.deepEqual({ ...view.headers_decoded }, { ...v3Header.headers_decoded })
    const edits: readonly (readonly [string, string])[] = [
      ['X-Top', 'one\ntwo'],
      ['X-End', 'line one\n line two\n'],
      ['X-CrLf-Tab', 'a\r\n\tb\r\n c'],
      ['X-Trail-Nl', 'value\r\n'],
    ]
    for (const [key, value] of edits) {
      v3Header.add_end(key, value)
      view.add_end(key, value)
    }
    v3Header.remove('received')
    view.remove('received')
    assert.equal(view.toString(), v3Header.toString().replace(/\r\n/g, '\n'))
    assert.deepEqual(view.get_all('x-trail-nl'), ['value\n'])
    // the message as written: v3 re-renders header_list with CRLF line endings (haraka-message-stream)
    const written = `${v3Header
      .lines()
      .map((l) => l.replace(/\r?\n/g, '\r\n'))
      .join('')}\r\n`
    assert.equal(h.render().toString(), written)
  })

  // v3 Header.add/add_end: a non-ASCII value goes through libmime.encodeWords(value, 'Q') before foldContinuations
  it('Q-encodes a non-ASCII value a v3 plugin adds, as v3 Header.add did', () => {
    const values: readonly string[] = [
      'café',
      '日本語のテキスト',
      'ok 👍 done',
      'plain ascii then naïve and résumé words end',
      `${'ü'.repeat(60)} tail ${'漢'.repeat(40)}`,
      'a\nb é',
      'é\n\tfold',
      '=?x?= é',
      'é_?=  two  spaces',
      'plain',
    ]
    const v3Header = new Transaction().header as V3Header
    v3Header.parse(['Subject: s\n'])
    const h = Headers.parse('Subject: s\r\n')
    const view = new LegacyHeader(() => h)
    for (const [i, value] of values.entries()) {
      v3Header.add_end(`X-End-${i}`, value)
      view.add_end(`X-End-${i}`, value)
      v3Header.add(`X-Top-${i}`, value)
      view.add(`X-Top-${i}`, value)
    }
    // a fold inside the non-ASCII run is encoded as =0D=0A; decoded, v3 drops the CR LF and @haraka/message-index
    // makes each a space, so only the encoded value is compared
    v3Header.add_end('X-Fold-In-Word', 'first é\r\n second ü\r\n')
    view.add_end('X-Fold-In-Word', 'first é\r\n second ü\r\n')
    assert.equal(view.get('x-fold-in-word'), 'first =?UTF-8?Q?=C3=A9=0D=0A_second_=C3=BC?=\n')
    for (const key of Object.keys(v3Header.headers).filter((k) => k !== 'x-fold-in-word')) {
      // v3 keeps an added value as added (CRLF folds, no trailing `\n`); the view reads every field as parsed
      const v3All = v3Header.get_all(key).map((v) => v.replace(/\r\n/g, '\n').replace(/\n?$/, '\n'))
      assert.deepEqual(view.get_all(key), v3All, `get_all ${key}`)
      assert.equal(view.get_decoded(key), v3Header.get_decoded(key), `get_decoded ${key}`)
    }
    assert.equal(view.get('x-end-2'), 'ok =?UTF-8?Q?=F0=9F=91=8D?= done\n')
    assert.equal(view.get_decoded('x-top-0'), 'café')
    const written = `${v3Header
      .lines()
      .map((l) => l.replace(/\r?\n/g, '\r\n'))
      .join('')}\r\n`
    assert.equal(h.render().toString(), written)
  })

  // haraka-message-stream 2.x options as v3 smtp_client uses them (GHSA-g5rr-3jv6-cjvv): `dot_stuffed: false` keeps
  // the SMTP stuffing and `ending_dot` always stuffs, so a content line "." never ends DATA at the next hop
  it('dot-stuffs for SMTP under the v3 pipe options', async () => {
    const ms = new LegacyMessageStream(() => bodyOf('S: 1\r\n\r\n.\r\n.y\r\n'))
    const piped = async (o: object) => {
      const sink = new PassThrough()
      const chunks: Buffer[] = []
      sink.on('data', (c: Buffer) => chunks.push(c))
      const ended = new Promise((resolve) => sink.on('end', resolve))
      ms.pipe(sink, { skip_headers: true, ...o })
      await ended
      return Buffer.concat(chunks).toString()
    }
    const data = (o: object) =>
      new Promise<string>((resolve) => ms.get_data({ skip_headers: true, ...o }, (b: Buffer) => resolve(b.toString())))
    assert.equal(await piped({ dot_stuffed: false, ending_dot: true }), '..\r\n..y\r\n.\r\n')
    assert.equal(await piped({ dot_stuffed: true, ending_dot: true }), '..\r\n..y\r\n.\r\n')
    assert.equal(await piped({ ending_dot: true }), '..\r\n..y\r\n.\r\n')
    assert.equal(await data({ dot_stuffed: false }), '..\r\n..y\r\n')
    assert.equal(await data({ dot_stuffing: true }), '..\r\n..y\r\n')
    assert.equal(await data({ dot_stuffed: true }), '.\r\n.y\r\n')
    assert.equal(await data({ dot_stuffed: true, dot_stuffing: true }), '.\r\n.y\r\n')
    assert.equal(await data({}), '.\r\n.y\r\n')
  })

  it('pipes and buffers the body with v3 options', async () => {
    const b = bodyOf('S: 1\r\n\r\nl1\r\n.l2\r\n')
    const ms = new LegacyMessageStream(() => b)
    const data = await new Promise<Buffer>((resolve) => ms.get_data(resolve))
    assert.equal(data.toString(), 'S: 1\r\n\r\nl1\r\n.l2\r\n')
    const lf = await new Promise<Buffer>((resolve) => ms.get_data({ line_endings: '\n', skip_headers: true }, resolve))
    assert.equal(lf.toString(), 'l1\n.l2\n')
    const sink = new PassThrough()
    const chunks: Buffer[] = []
    sink.on('data', (c: Buffer) => chunks.push(c))
    const ended = new Promise((resolve) => sink.on('end', resolve))
    ms.pipe(sink, { dot_stuffing: true, ending_dot: true, skip_headers: true })
    await ended
    assert.equal(Buffer.concat(chunks).toString(), 'l1\r\n..l2\r\n.\r\n')
    const clamd = new PassThrough()
    const cl: Buffer[] = []
    clamd.on('data', (c: Buffer) => cl.push(c))
    const clEnded = new Promise((resolve) => clamd.on('end', resolve))
    ms.pipe(clamd, { clamd_style: true })
    await clEnded
    const all = Buffer.concat(cl)
    assert.equal(all.subarray(0, 10).toString(), 'zINSTREAM\0')
    assert.deepEqual([...all.subarray(-4)], [0, 0, 0, 0])
    const failing = new Writable({ write: (_c, _e, cb) => cb(new Error('disk full')) })
    const failed = new Promise((resolve) => failing.on('error', resolve))
    ms.pipe(failing)
    assert.match(String(await failed), /disk full/)
    // a destination that pushes back: the pipe waits for 'drain' between chunks
    const big = bodyOf(`S: 1\r\n\r\n${'x'.repeat(200_000)}\r\n`)
    let seen = 0
    const slow = new Writable({
      highWaterMark: 16,
      write: (c: Buffer, _e, cb) => {
        seen += c.length
        setImmediate(cb)
      },
    })
    const finished = new Promise((resolve) => slow.on('finish', resolve))
    new LegacyMessageStream(() => big).pipe(slow)
    await finished
    assert.ok(seen > 200_000)
    // an old-style destination (haraka-plugin-dkim's DKIMSignStream): write() returns undefined and never emits
    // 'drain'; only `false` means full, as in Node's pipe
    const written: Buffer[] = []
    let oldEnded = false
    const oldStyle = Object.assign(new EventEmitter(), {
      write: (c: Buffer) => void written.push(Buffer.from(c)),
      end: () => {
        oldEnded = true
      },
    })
    new LegacyMessageStream(() => big).pipe(oldStyle as unknown as Writable)
    await waitFor(() => oldEnded, 'the old-style stream to end', { timeoutMs: 2000 })
    assert.equal(Buffer.concat(written).length, 200_010)
    const stopped = new PassThrough()
    ms.pipe(stopped)
    ms.unpipe(stopped).unpipe()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stopped.read(), null)
    assert.equal(stopped.writableEnded, false)
    const none = new LegacyMessageStream(() => null)
    assert.equal((await new Promise<Buffer>((resolve) => none.get_data(resolve))).length, 0)
    const open = new PassThrough()
    none.pipe(open, { end: false })
    assert.equal(open.writableEnded, false)
    const closed = new PassThrough()
    none.pipe(closed)
    assert.equal(closed.writableEnded, true)
  })

  // haraka-plugin-dkim 2.x (pipe_until_done): once('error') before the pipe, removeListener after; v3's MessageStream
  // is a Stream, so an EventEmitter
  it("is an EventEmitter that emits a body read error to its listeners, as v3's MessageStream", async () => {
    const broken = {
      stream: () =>
        new ReadableStream<Uint8Array>({
          pull: (c) => c.error(new Error('spool gone')),
        }),
    } as unknown as MessageBody
    const ms = new LegacyMessageStream(() => broken)
    assert.ok(ms instanceof EventEmitter)
    const seen = new Promise<Error>((resolve) => ms.once('error', resolve))
    const dest = new PassThrough()
    const destroyed = new Promise<Error>((resolve) => dest.on('error', resolve))
    ms.pipe(dest)
    assert.match(String(await seen), /spool gone/)
    assert.match(String(await destroyed), /spool gone/)
    const onError = () => undefined
    ms.on('error', onError)
    ms.removeListener('error', onError)
    assert.equal(ms.listenerCount('error'), 0)
    // no listener: the destination still gets the error, and nothing throws
    const quiet = new PassThrough()
    const quietDestroyed = new Promise<Error>((resolve) => quiet.on('error', resolve))
    ms.pipe(quiet)
    assert.match(String(await quietDestroyed), /spool gone/)
  })

  it('pauses and resumes a pipe', async () => {
    const ms = new LegacyMessageStream(() => bodyOf('S: 1\r\n\r\nl1\r\n'))
    const sink = new PassThrough()
    const chunks: Buffer[] = []
    sink.on('data', (c: Buffer) => chunks.push(c))
    const ended = new Promise((resolve) => sink.on('end', resolve))
    ms.pause()
    ms.pipe(sink)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(chunks, [])
    ms.resume()
    await ended
    assert.equal(Buffer.concat(chunks).toString(), 'S: 1\r\n\r\nl1\r\n')
    ms.destroy()
  })

  it('stops reading the body when a full destination is destroyed', async () => {
    let cancelled = false
    const endless = {
      stream: () =>
        new ReadableStream<Uint8Array>({
          pull: (c) => c.enqueue(new Uint8Array(1024)),
          cancel: () => {
            cancelled = true
          },
        }),
    } as unknown as MessageBody
    const stuck = new Writable({ highWaterMark: 16, write: () => undefined })
    new LegacyMessageStream(() => endless).pipe(stuck)
    await new Promise((resolve) => setImmediate(resolve))
    stuck.destroy()
    await waitFor(() => cancelled, 'the body reader to be cancelled')
  })

  // Haraka 3.5 (haraka/Haraka#3738): a plugin awaits get_data() or reads the stream with for await
  it('resolves get_data() and iterates the body, also with no body', async () => {
    const ms = new LegacyMessageStream(() => bodyOf('S: 1\r\n\r\nl1\r\n'))
    assert.equal((await ms.get_data()).toString(), 'S: 1\r\n\r\nl1\r\n')
    assert.equal((await ms.get_data({ line_endings: '\n', skip_headers: true })).toString(), 'l1\n')
    const chunks: Buffer[] = []
    for await (const chunk of ms) chunks.push(chunk)
    assert.equal(Buffer.concat(chunks).toString(), 'S: 1\r\n\r\nl1\r\n')
    const none = new LegacyMessageStream(() => null)
    assert.equal((await none.get_data()).length, 0)
    for await (const _ of none) assert.fail('no body yields no chunk')
  })
})

describe('metrics, dns, notes, routes, config helpers', () => {
  it('renders counters, gauges and histograms in Prometheus text', async () => {
    const m = new Registry()
    m.counter('a_total', 'A', ['k']).inc({ k: 'x"y' })
    m.counter('a_total', 'A', ['k']).inc({ k: 'x"y' }, 2)
    m.counter('b_total', 'B', ['k']).inc()
    const g = m.gauge('g', 'G')
    g.set(5)
    g.dec(undefined, 2)
    m.gauge('empty', 'E')
    m.histogram('h_seconds', 'H', [0.1, 1]).observe(0.5)
    const out = await m.render()
    assert.match(out, /haraka_a_total\{k="x\\"y"\} 3/)
    assert.match(out, /haraka_g 3/)
    assert.match(out, /haraka_empty 0/)
    assert.match(
      out,
      /haraka_h_seconds_bucket\{le="0\.1"\} 0\nharaka_h_seconds_bucket\{le="1"\} 1\nharaka_h_seconds_bucket\{le="\+Inf"\} 1/,
    )
  })

  it('the system resolver maps node:dns answers and errors', async () => {
    const fail = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }))
    const seam = {
      resolve4: async () => ['192.0.2.1'],
      resolve6: async () => ['::1'],
      resolveMx: async () => [{ exchange: 'mx', priority: 1 }],
      resolveTxt: async () => [['a', 'b']],
      resolvePtr: fail('ENOTFOUND'),
      resolveCname: fail('ENODATA'),
      resolveNs: fail('ETIMEOUT'),
      resolveSrv: fail('EWEIRD'),
      resolveSoa: async () => ({ nsname: 'ns' }),
      cancel: () => undefined,
    }
    const lookups: Record<string, unknown>[] = []
    const onLookup = (m: unknown) => void lookups.push(m as Record<string, unknown>)
    diagnostics_channel.subscribe('haraka:dns:lookup', onLookup)
    const dns = systemResolver(seam as never)
    try {
      assert.deepEqual((await dns.resolve('x', 'A')).records, ['192.0.2.1'])
      assert.deepEqual((await dns.resolve('x', 'AAAA')).records, ['::1'])
      assert.equal((await dns.resolve('x', 'MX')).records.length, 1)
      assert.deepEqual((await dns.resolve('x', 'TXT')).records, ['ab'])
      assert.equal((await dns.resolve('x', 'PTR')).nxdomain, true)
      assert.deepEqual((await dns.resolve('x', 'CNAME')).records, [])
      await assert.rejects(dns.resolve('x', 'NS'), (e: { temporary: boolean }) => e.temporary)
      await assert.rejects(
        dns.resolve('x', 'SRV'),
        (e: { code: string; temporary: boolean }) => e.code === 'DNS_EWEIRD' && !e.temporary,
      )
      assert.equal((await dns.resolve('x', 'SOA')).records.length, 1)
      await assert.rejects(dns.resolve('x', 'TLSA'), /DNSSEC/)
      const ac = new AbortController()
      ac.abort()
      await assert.rejects(dns.resolve('x', 'A', ac.signal))
      const slow = systemResolver(
        Object.assign({}, seam, {
          resolve4: () =>
            new Promise((_r, rej) => setTimeout(() => rej(Object.assign(new Error('c'), { code: 'ECANCELLED' })), 20)),
        }) as never,
      )
      const mid = new AbortController()
      const pending = slow.resolve('x', 'A', mid.signal)
      mid.abort()
      await assert.rejects(pending, { name: 'AbortError' })
      const live = new AbortController()
      assert.equal((await dns.resolve('x', 'A', live.signal)).authenticated, false)
      const plain = systemResolver(
        Object.assign({}, seam, {
          resolve4: async () => {
            throw new Error('x')
          },
        }) as never,
      )
      await assert.rejects(plain.resolve('x', 'A'), /DNS_FAILED|A x/)
    } finally {
      diagnostics_channel.unsubscribe('haraka:dns:lookup', onLookup)
    }
    assert.deepEqual(
      lookups.map((l) => [l.type, l.result, l.error, (l.durationMs as number) >= 0]),
      [
        ['A', 'ok', undefined, true],
        ['AAAA', 'ok', undefined, true],
        ['MX', 'ok', undefined, true],
        ['TXT', 'ok', undefined, true],
        ['PTR', 'nxdomain', undefined, true],
        ['CNAME', 'nodata', undefined, true],
        ['NS', 'error', 'DNS_ETIMEOUT', true],
        ['SRV', 'error', 'DNS_EWEIRD', true],
        ['SOA', 'ok', undefined, true],
        ['TLSA', 'error', 'DNS_UNSUPPORTED', true],
        // the aborted lookup and the one its caller cut short publish nothing
        ['A', 'ok', undefined, true],
        ['A', 'error', 'DNS_FAILED', true],
      ],
    )
  })

  it('the system resolver asks node:dns for the A-label of a U-label name', async () => {
    const asked: string[] = []
    const seam = {
      resolveMx: async (name: string) => {
        asked.push(name)
        return []
      },
    }
    await systemResolver(seam as never).resolve('BÜCHER.example', 'MX')
    await systemResolver(seam as never).resolve('_dmarc.Example.COM', 'MX')
    assert.deepEqual(asked, ['xn--bcher-kva.example', '_dmarc.example.com'])
  })

  it('an aborted lookup leaves the other queries of the shared resolver running', async () => {
    // a DNS server that never answers: each query ends by the resolver's own timeout
    const silent = dgram.createSocket('udp4')
    await new Promise<void>((r) => silent.bind(0, '127.0.0.1', r))
    try {
      const resolver = new Resolver({ timeout: 300, tries: 1 })
      resolver.setServers([`127.0.0.1:${silent.address().port}`])
      const dns = systemResolver(resolver)
      const gone = new AbortController()
      const mine = dns.resolve('a.example', 'A', gone.signal)
      const theirs = dns.resolve('b.example', 'A', new AbortController().signal)
      gone.abort()
      await assert.rejects(mine, { name: 'AbortError' })
      // before: resolver.cancel() ended this one too, as ECANCELLED
      await assert.rejects(theirs, { code: 'DNS_ETIMEOUT' })
    } finally {
      silent.close()
    }
  })

  it('the layered certificate store lists every certificate with the store serving it, tls.ini last', async () => {
    const creds = (names: string[], notAfter: number) => ({ key: 'k', cert: 'c', names, notAfter })
    const acme = {
      name: 'acme',
      lookup: async () => creds(['a.example'], 20),
      list: async () => [{ names: ['a.example', 'www.example'], notAfter: 20 }],
    }
    const silent = { name: 'files', lookup: async () => creds(['f.example'], 10) }
    const both = layeredCertStore([acme, silent] as never, creds(['mx.example'], 30))
    assert.deepEqual(await both.list?.(), [
      { store: 'acme', names: ['a.example', 'www.example'], notAfter: 20 },
      { store: 'tls.ini', names: ['mx.example'], notAfter: 30 },
    ])
    assert.deepEqual(await layeredCertStore([], null).list?.(), [])
  })

  it('notes keep JSON only; hook table defaults; mount matching', () => {
    const circular: Record<string, unknown> = { a: 1, f: () => 1, n: 1n }
    circular.self = circular
    assert.deepEqual(jsonNotes(circular), { a: 1 })
    const view = targetContext.view({ queue_id: 'q1', id: 'x' })
    assert.deepEqual(view.logContext, { queue_id: 'q1' })
    assert.deepEqual(targetContext.view(undefined).logContext, { scope: 'worker:0' })
    assert.deepEqual(targetContext.view({ id: 'c1' }).logContext, { conn_id: 'c1' })
    const table = createHookTable(() => undefined as never, {
      imap_connect: { kind: 'decide', context: targetContext } as never,
    }) as unknown as Record<string, { kind: string }>
    assert.equal(table.imap_connect?.kind, 'decide')
    const m = (prefix: string) => ({ prefix, auth: 'none' as const, handle: async () => new Response() })
    const mounts = [m('/'), m('/jmap'), m('/api/v1/')]
    assert.equal(matchMount(mounts, '/jmap/x')?.prefix, '/jmap')
    assert.equal(matchMount(mounts, '/jmapx')?.prefix, '/')
    assert.equal(matchMount(mounts, '/api/v1/livez')?.prefix, '/api/v1/')
    assert.equal(matchMount([m('/jmap')], '/other'), undefined)
    const root = { ...m('/'), exact: true }
    assert.equal(matchMount([root, m('/jmap')], '/'), root)
    assert.equal(matchMount([root, m('/jmap')], '/jmap')?.prefix, '/jmap')
    assert.equal(matchMount([root], '/x'), undefined)
  })

  it('config helpers', async () => {
    const log = createLogger({ sinks: [textSink(() => undefined)], level: 'emerg' }, { scope: 'config' })
    assert.equal(workerCount('0'), 0)
    assert.equal(workerCount('3'), 3)
    assert.ok(workerCount('cpus') >= 1)
    assert.throws(() => workerCount('-1'), /nodes must be/)
    const loader = createConfigLoader(
      {
        kind: 'objects',
        objects: { me: ' mx.x ', services: ['smtp', 'imap'], smtp: { 'listener:a': { port: 'x' } } },
        env: false,
      },
      log,
    )
    assert.equal(await readMe(loader), 'mx.x')
    assert.deepEqual(await readServices(loader), ['smtp', 'imap'])
    await assert.rejects(readListeners(loader), /listener:a/)
    const empty = createConfigLoader({ kind: 'objects', objects: {}, env: false }, log)
    assert.ok((await readMe(empty)).length > 0)
    assert.deepEqual(await readServices(empty), ['smtp', 'outbound'])
    assert.deepEqual(await readServices(empty, false), ['smtp'])
    assert.deepEqual(
      (await readListeners(empty)).map((l) => [l.name, l.port]),
      [['smtp', 25]],
    )
    const v3 = (main: Record<string, string>) =>
      readListeners(createConfigLoader({ kind: 'objects', objects: { smtp: { main } }, env: false }, log)).then((ls) =>
        ls.map((l) => [l.name, l.host, l.port, l.tls]),
      )
    // v3 refused MAIL on 587 and 465 until the session relayed (Haraka 3.4.2 connection.js cmd_mail); no sender check
    const auth = await readListeners(
      createConfigLoader(
        { kind: 'objects', objects: { smtp: { main: { listen: '[::0]:25,[::0]:587,[::0]:465' } } }, env: false },
        log,
      ),
    )
    assert.deepEqual(
      auth.map((l) => [l.port, l.auth, l.sender_check]),
      [
        [25, 'optional', false],
        [587, 'required', false],
        [465, 'required', false],
      ],
    )
    assert.deepEqual(await v3({ listen: '127.0.0.1:2525, [::0]:465 ,mx.example' }), [
      ['smtp', '127.0.0.1', 2525, 'starttls'],
      ['smtp-2', '::', 465, 'implicit'],
      ['smtp-3', 'mx.example', 25, 'starttls'],
    ])
    assert.deepEqual(await v3({ port: '2526', listen_host: '[::1]', smtps_port: '2526' }), [
      ['smtp', '::1', 2526, 'implicit'],
    ])
    assert.deepEqual(await v3({ port: '2527' }), [['smtp', '::', 2527, 'starttls']])
    assert.deepEqual(await v3({ port: '2528', listen_host: '::0' }), [['smtp', '::', 2528, 'starttls']])
    assert.deepEqual(await v3({ listen: '' }), [['smtp', '0.0.0.0', 25, 'starttls']])
    await assert.rejects(v3({ listen: 'a:b:c' }), /cannot parse 'a:b:c'/)
    // v3 #3713: v3 listens on a unix socket path; v4 listens on TCP only
    await assert.rejects(
      v3({ listen: '127.0.0.1:25,/run/haraka.sock:660' }),
      /\/run\/haraka\.sock:660: a unix socket listener is not supported; listen on 127\.0\.0\.1 or ::1$/,
    )
  })

  it('admin routes without a queue answer 503; method mismatch 405', async () => {
    const routes = adminCoreRoutes({
      health: () => ({ live: false, ready: false, checks: [] }),
      metrics: () => '',
      explain: async () => null,
      queue: () => undefined,
      egress: () => undefined,
      audit: () => {},
      operator: () => false,
    })
    const mount = adminMount(() => routes)
    const call = (path: string, method = 'GET') =>
      mount.handle(new Request(`http://x/api/v1${path}`, { method }), new AbortController().signal)
    assert.equal((await call('/livez')).status, 503)
    assert.equal((await call('/readyz')).status, 503)
    for (const [p, m] of [
      ['/queue', 'GET'],
      ['/queue/stats', 'GET'],
      ['/queue/x', 'GET'],
      ['/queue/retry', 'POST'],
      ['/queue/x', 'DELETE'],
      ['/queue/suspend', 'POST'],
    ]) {
      assert.equal((await call(p as string, m)).status, 503, `${m} ${p}`)
    }
    assert.equal((await call('/explain/x')).status, 404)
    const seen: unknown[] = []
    const withQueue = adminCoreRoutes({
      health: () => ({ live: true, ready: true, checks: [] }),
      metrics: () => '',
      explain: async () => null,
      queue: () =>
        ({
          list: async (f: unknown, page: unknown) => {
            seen.push(f, page)
            return { items: [], cursor: null }
          },
        }) as never,
      egress: () => undefined,
      audit: () => {},
      operator: () => false,
    })
    const m2 = adminMount(() => withQueue)
    await m2.handle(
      new Request(
        'http://x/api/v1/queue?class=remote&domain=d&from=f&rcpt=r&state=deferred&older_than=5&cursor=c1&limit=2000',
      ),
      new AbortController().signal,
    )
    await m2.handle(new Request('http://x/api/v1/queue?state=bogus'), new AbortController().signal)
    assert.deepEqual(seen, [
      { class: 'remote', domain: 'd', from: 'f', rcpt: 'r', state: 'deferred', olderThan: 5 },
      { limit: 1000, cursor: 'c1' },
      {},
      { limit: 100 },
    ])
    assert.equal((await mount.handle(new Request('http://x/api/v1'), new AbortController().signal)).status, 404)
    const badCursor = adminCoreRoutes({
      health: () => ({ live: true, ready: true, checks: [] }),
      metrics: () => '',
      explain: async () => null,
      queue: () =>
        ({
          list: async () => {
            throw new RangeError('bad list cursor')
          },
        }) as never,
      egress: () => undefined,
      audit: () => {},
      operator: () => true,
    })
    const res = await adminMount(() => badCursor).handle(
      new Request('http://x/api/v1/queue?cursor=x'),
      new AbortController().signal,
    )
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { error: 'bad list cursor' })
    // a removal of an item under delivery is made when its attempt ends
    const pending = adminCoreRoutes({
      health: () => ({ live: true, ready: true, checks: [] }),
      metrics: () => '',
      explain: async () => null,
      queue: () => ({ remove: async () => 'pending' }) as never,
      egress: () => undefined,
      audit: () => {},
      operator: () => true,
    })
    const del = await adminMount(() => pending).handle(
      new Request('http://x/api/v1/queue/q1', { method: 'DELETE' }),
      new AbortController().signal,
    )
    assert.equal(del.status, 202)
    assert.deepEqual(await del.json(), { pending: true })
  })
})
