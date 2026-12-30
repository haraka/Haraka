import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { EngineAction } from '../src/index.ts'
import {
  bdatFramer,
  createClientEngine,
  dotStuffer,
  formatCommand,
  mailParams,
  parseCapabilities,
  planTls,
  rcptParams,
} from '../src/index.ts'
import type { SmtpClientEngine, SmtpClientEvent, SmtpClientOptions, SmtpCommand } from '../src/index.ts'
import { Harness } from './support.ts'

const bytesOf = async (s: ReadableStream<Uint8Array>) => {
  const parts: Uint8Array[] = []
  for await (const c of s) parts.push(c)
  return Buffer.concat(parts).toString('latin1')
}
const streamOf = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const x of chunks) c.enqueue(Buffer.from(x, 'latin1'))
      c.close()
    },
  })

const MAIL: SmtpCommand = { verb: 'MAIL', from: { raw: 'a@b.test', utf8: false }, params: { SIZE: '10' } }
const rcpt = (to: string): SmtpCommand => ({ verb: 'RCPT', to: { raw: to, utf8: false }, params: {} })
const caps = (...lines: string[]) => parseCapabilities({ code: 250, lines: ['peer', ...lines] })

/** Drives one client engine with scripted server bytes. */
class Client {
  readonly engine: SmtpClientEngine
  readonly events: SmtpClientEvent[] = []
  readonly actions: EngineAction<SmtpClientEvent>[] = []
  out = ''
  constructor(opts: Partial<SmtpClientOptions> = {}) {
    this.engine = createClientEngine({ mode: 'smtp', helo: 'me.test', maxReplyLines: 100, ...opts })
  }
  #apply(actions: readonly EngineAction<SmtpClientEvent>[]) {
    for (const a of actions) {
      this.actions.push(a)
      if (a.type === 'write') this.out += Buffer.from(a.bytes).toString('latin1')
      if (a.type === 'event') this.events.push(a.event)
    }
    return this
  }
  push(text: string) {
    return this.#apply(this.engine.push(Buffer.from(text, 'latin1')))
  }
  send(...commands: SmtpCommand[]) {
    return this.#apply(this.engine.submit({ type: 'send', commands }))
  }
  submit(input: Parameters<SmtpClientEngine['submit']>[0]) {
    return this.#apply(this.engine.submit(input))
  }
  transport(e: Parameters<SmtpClientEngine['transport']>[0]) {
    return this.#apply(this.engine.transport(e))
  }
  take() {
    const o = this.out
    this.out = ''
    return o
  }
  last() {
    return this.events.at(-1)
  }
}

const ehlo = (c: Client, ...lines: string[]) => {
  c.push('220 peer ESMTP\r\n')
  c.send({ verb: 'EHLO', host: 'me.test' })
  const all = ['peer hi', ...lines]
  c.push(all.map((l, i) => `250${i === all.length - 1 ? ' ' : '-'}${l}\r\n`).join(''))
  c.take()
  return c
}

describe('client engine', () => {
  it('reads the greeting and capabilities, and sends one command at a time without PIPELINING', () => {
    const c = new Client().push('220 peer').push(' ESMTP\r\n')
    assert.deepEqual(c.last(), { type: 'greeting', reply: { code: 220, lines: ['peer ESMTP'] } })
    c.send({ verb: 'EHLO', host: 'me.test' })
    assert.equal(c.take(), 'EHLO me.test\r\n')
    c.push('250-peer hi\r\n250-SIZE 1000\r\n250 8BITMIME\r\n')
    const ev = c.last()
    assert.equal(ev?.type, 'capabilities')
    assert.deepEqual(ev?.type === 'capabilities' && [...ev.capabilities], [
      ['SIZE', ['1000']],
      ['8BITMIME', []],
    ])
    c.send(MAIL, rcpt('x@y'))
    assert.equal(c.take(), 'MAIL FROM:<a@b.test> SIZE=10\r\n')
    c.push('250 ok\r\n')
    assert.equal(c.take(), 'RCPT TO:<x@y>\r\n')
    assert.deepEqual(c.last(), { type: 'reply', command: 'MAIL', reply: { code: 250, lines: ['ok'] } })
  })

  it('pipelines a group and matches replies in order (RFC 2920)', () => {
    const c = ehlo(new Client(), 'PIPELINING', 'ENHANCEDSTATUSCODES')
    c.send(MAIL, rcpt('x@y'), rcpt('z@y'), { verb: 'DATA' }, { verb: 'QUIT' })
    assert.equal(c.take(), 'MAIL FROM:<a@b.test> SIZE=10\r\nRCPT TO:<x@y>\r\nRCPT TO:<z@y>\r\nDATA\r\n')
    c.push('250 2.1.0 ok\r\n250 2.1.5 ok\r\n550 5.1.1 no such user\r\n354 go\r\n')
    const replies = c.events.filter((e) => e.type === 'reply')
    assert.deepEqual(
      replies.map((e) => e.type === 'reply' && [e.command, e.reply.code, e.reply.enhanced, e.reply.lines[0]]),
      [
        ['MAIL', 250, '2.1.0', 'ok'],
        ['RCPT', 250, '2.1.5', 'ok'],
        ['RCPT', 550, '5.1.1', 'no such user'],
        ['DATA', 354, undefined, 'go'],
      ],
    )
    assert.equal(c.take(), '', 'QUIT waits behind DATA')
  })

  it('sends the body dot-stuffed after 354, then waits for the final reply before more commands', async () => {
    const c = ehlo(new Client(), 'PIPELINING')
    c.send(MAIL, rcpt('x@y'), { verb: 'DATA' })
    c.push('250 ok\r\n250 ok\r\n354 go\r\n')
    c.take()
    c.submit({ type: 'data', source: streamOf('a\r\n.b\r\n'), chunking: false })
    c.send({ verb: 'RSET' })
    const ws = c.actions.findLast((a) => a.type === 'write-stream')
    assert.equal(await bytesOf((ws as { source: ReadableStream<Uint8Array> }).source), 'a\r\n..b\r\n.\r\n')
    assert.equal(c.take(), '', 'RSET waits for the end of data')
    c.push('250 queued\r\n')
    assert.deepEqual(c.events.at(-1), { type: 'reply', command: 'DATA-END', reply: { code: 250, lines: ['queued'] } })
    assert.equal(c.take(), 'RSET\r\n', 'connection reuse: RSET goes after the reply')
    c.push('250 reset\r\n')
    c.send(MAIL)
    assert.equal(c.take(), 'MAIL FROM:<a@b.test> SIZE=10\r\n')
  })

  it('refuses data before 354, and BDAT without CHUNKING and PIPELINING', () => {
    const c = ehlo(new Client(), 'CHUNKING')
    assert.throws(() => c.submit({ type: 'data', source: streamOf('x'), chunking: false }), /354/)
    assert.throws(() => c.submit({ type: 'data', source: streamOf('x'), chunking: true }), /CHUNKING and PIPELINING/)
  })

  it('frames BDAT chunks and reports the last reply as DATA-END (RFC 3030)', async () => {
    const c = ehlo(new Client(), 'PIPELINING', 'CHUNKING')
    c.send(MAIL, rcpt('x@y'))
    c.submit({ type: 'data', source: streamOf('hello', '', ' world'), chunking: true })
    const ws = c.actions.findLast((a) => a.type === 'write-stream') as { source: ReadableStream<Uint8Array> }
    assert.equal(await bytesOf(ws.source), 'BDAT 5\r\nhelloBDAT 6\r\n worldBDAT 0 LAST\r\n')
    c.push('250 ok\r\n250 ok\r\n250 5 octets\r\n250 6 octets\r\n250 queued\r\n')
    assert.deepEqual(
      c.events.filter((e) => e.type === 'reply').map((e) => e.type === 'reply' && e.command),
      ['MAIL', 'RCPT', 'BDAT', 'BDAT', 'DATA-END'],
    )
  })

  it('collects one reply per accepted recipient in LMTP (RFC 2033 §4.2)', () => {
    const c = new Client({ mode: 'lmtp' })
    c.push('220 store LMTP\r\n')
    c.send({ verb: 'LHLO', host: 'me' })
    c.push('250-store\r\n250 PIPELINING\r\n')
    c.send(MAIL, rcpt('a@x'), rcpt('b@x'), rcpt('c@x'), { verb: 'DATA' })
    c.push('250 ok\r\n250 ok\r\n550 no\r\n250 ok\r\n354 go\r\n')
    c.submit({ type: 'data', source: streamOf('x\r\n'), chunking: false })
    c.send({ verb: 'QUIT' })
    c.push('250 a delivered\r\n')
    assert.notEqual(c.last()?.type, 'lmtp-replies')
    c.push('452 c over quota\r\n')
    assert.deepEqual(c.last(), {
      type: 'lmtp-replies',
      replies: [
        { code: 250, lines: ['a delivered'] },
        { code: 452, lines: ['c over quota'] },
      ],
    })
    assert.match(c.take(), /QUIT\r\n$/)
  })

  it('flushes partial LMTP replies on eof, idle timeout and protocol errors so answered recipients are not re-delivered (#3673)', () => {
    const startLmtp = () => {
      const c = new Client({ mode: 'lmtp', maxReplyLines: 3 })
      c.push('220 store LMTP\r\n')
      c.send({ verb: 'LHLO', host: 'me' })
      c.push('250-store\r\n250 PIPELINING\r\n')
      c.send(MAIL, rcpt('a@x'), rcpt('b@x'), { verb: 'DATA' })
      c.push('250 ok\r\n250 ok\r\n250 ok\r\n354 go\r\n')
      c.submit({ type: 'data', source: streamOf('x\r\n'), chunking: false })
      return c
    }

    // Drop after 1 of 2 replies -> emits partial lmtp-replies before closed
    const dropped = startLmtp()
    dropped.push('250 a delivered\r\n')
    assert.deepEqual(dropped.engine.pendingLmtpReplies, [{ code: 250, lines: ['a delivered'] }])
    dropped.transport({ type: 'eof', error: new Error('reset') })
    const dropLmtp = dropped.events.find((e) => e.type === 'lmtp-replies')
    assert.deepEqual(dropLmtp, { type: 'lmtp-replies', replies: [{ code: 250, lines: ['a delivered'] }] })
    assert.equal(dropped.last()?.type, 'closed')

    // Idle timeout after 1 of 2 replies -> emits partial lmtp-replies before closed
    const idle = startLmtp()
    idle.push('250 a delivered\r\n')
    idle.transport({ type: 'timer', name: 'idle' })
    assert.deepEqual(
      idle.events.find((e) => e.type === 'lmtp-replies'),
      { type: 'lmtp-replies', replies: [{ code: 250, lines: ['a delivered'] }] },
    )
    assert.equal(idle.last()?.type, 'closed')

    // Oversized reply on rcpt 2 after rcpt 1 got 250 -> emits partial lmtp-replies before protocol-error
    const over = startLmtp()
    over.push('250 a delivered\r\n')
    over.push('250-1\r\n250-2\r\n250-3\r\n250 4\r\n')
    assert.deepEqual(
      over.events.find((e) => e.type === 'lmtp-replies'),
      { type: 'lmtp-replies', replies: [{ code: 250, lines: ['a delivered'] }] },
    )
    assert.ok(over.events.some((e) => e.type === 'protocol-error' && e.error === 'reply-too-long'))

    // Drop BEFORE any LMTP reply -> emits NO lmtp-replies
    const none = startLmtp()
    none.transport({ type: 'eof' })
    assert.equal(
      none.events.some((e) => e.type === 'lmtp-replies'),
      false,
    )
  })

  it('caps single terminated reply line and multi-line reply total bytes (#3671)', () => {
    // Terminated single line over REPLY_LINE_MAX (4096) in one chunk
    const oneLong = new Client().push(`220 ${'x'.repeat(5000)}\r\n`)
    assert.deepEqual(oneLong.events[0], { type: 'protocol-error', error: 'reply-too-long' })

    // Multi-line reply within line count (maxReplyLines=100) but over 64 KiB total UTF-8 bytes
    const c = new Client({ maxReplyLines: 100 })
    const line = `220-${'a'.repeat(2000)}\r\n`
    c.push(line.repeat(35))
    assert.deepEqual(c.events[0], { type: 'protocol-error', error: 'reply-too-long' })
  })

  it('parses EHLO keywords case-insensitively and ignores hyphenated lookalikes (#3667)', () => {
    const parsed = parseCapabilities({
      code: 250,
      lines: [
        'peer.test',
        'starttls-ext',
        'starttls',
        'auth\tplain login',
        'size 12345',
        'pipelining',
        'smtputf8',
        '8bitmime',
        'dsn',
      ],
    })
    assert.equal(parsed.has('STARTTLS'), true)
    assert.equal(parsed.has('STARTTLS-EXT'), true)
    assert.deepEqual(parsed.get('AUTH'), ['plain', 'login'])
    assert.deepEqual(parsed.get('SIZE'), ['12345'])
    assert.equal(parsed.has('PIPELINING'), true)
    assert.equal(parsed.has('SMTPUTF8'), true)
    assert.equal(parsed.has('8BITMIME'), true)
    assert.equal(parsed.has('DSN'), true)
    const lookalikeOnly = parseCapabilities({ code: 250, lines: ['peer.test', 'starttls-ext'] })
    assert.equal(lookalikeOnly.has('STARTTLS'), false)
  })

  it('runs a SASL exchange', () => {
    const c = ehlo(new Client(), 'AUTH PLAIN LOGIN')
    c.send({ verb: 'AUTH', mechanism: 'LOGIN', initialResponse: null })
    c.push('334 VXNlcm5hbWU6\r\n')
    assert.deepEqual(c.last(), { type: 'auth-challenge', challenge: 'VXNlcm5hbWU6' })
    c.submit({ type: 'auth-response', response: 'dXNlcg==' })
    assert.equal(c.take(), 'AUTH LOGIN\r\ndXNlcg==\r\n')
    c.push('334 UGFzc3dvcmQ6\r\n')
    c.submit({ type: 'auth-response', response: 'cGFzcw==' })
    c.push('235 2.7.0 ok\r\n')
    assert.deepEqual(c.last(), { type: 'reply', command: 'AUTH', reply: { code: 235, lines: ['2.7.0 ok'] } })
  })

  it('upgrades on 220 to STARTTLS, drops plaintext after it, and needs EHLO again', () => {
    const c = ehlo(new Client(), 'STARTTLS', 'PIPELINING')
    c.send({ verb: 'STARTTLS' }, MAIL)
    assert.equal(c.take(), 'STARTTLS\r\n')
    c.push('220 go ahead\r\n250 injected\r\n')
    assert.ok(c.actions.some((a) => a.type === 'starttls'))
    assert.equal(c.engine.buffered, 0, 'bytes after the 220 are discarded (STARTTLS response injection)')
    c.push('250 also ignored\r\n')
    c.transport({ type: 'tls-established', tls: { version: 'TLSv1.3' } as never })
    assert.equal(c.last()?.type, 'tls-established')
    assert.equal((c.engine as unknown as { capabilities: Map<string, unknown> }).capabilities.size, 0)
    assert.equal(c.take(), '', 'the queued MAIL was dropped: EHLO first')
  })

  it('closes on QUIT, on 421, on eof, on TLS failure and idle', () => {
    const q = ehlo(new Client())
    q.send({ verb: 'QUIT' })
    q.push('221 bye\r\n')
    assert.deepEqual(q.last(), { type: 'closed' })
    assert.deepEqual(q.engine.push(Buffer.from('x')), [])
    assert.deepEqual(q.engine.submit({ type: 'send', commands: [] }), [])
    assert.deepEqual(q.engine.transport({ type: 'eof' }), [])
    const busy = ehlo(new Client())
    busy.send({ verb: 'NOOP', argument: '' })
    busy.push('421 shutting down\r\n')
    assert.ok(busy.actions.some((a) => a.type === 'close'))
    const eof = new Client().transport({ type: 'eof', error: new Error('reset') })
    assert.equal((eof.last() as { error?: Error }).error?.message, 'reset')
    assert.deepEqual(new Client().transport({ type: 'eof' }).last(), { type: 'closed' })
    const tf = new Client().transport({ type: 'tls-failed', error: new Error('bad cert') })
    assert.equal((tf.last() as { error?: Error }).error?.message, 'bad cert')
    const idle = new Client().transport({ type: 'timer', name: 'other' }).transport({ type: 'drained' })
    assert.equal(idle.events.length, 0)
    idle.transport({ type: 'timer', name: 'idle' })
    assert.equal((idle.last() as { error?: Error }).error?.message, 'idle timeout')
  })

  it('fails on malformed, mixed, too long and unexpected replies', () => {
    const bad = new Client().push('hello\r\n')
    assert.deepEqual(bad.events[0], { type: 'protocol-error', error: 'bad-reply' })
    const mixed = new Client().push('220-a\r\n421 b\r\n')
    assert.deepEqual(mixed.events[0], { type: 'protocol-error', error: 'bad-reply' })
    const many = new Client({ maxReplyLines: 2 }).push('220-a\r\n220-b\r\n220 c\r\n')
    assert.deepEqual(many.events[0], { type: 'protocol-error', error: 'reply-too-long' })
    const long = new Client().push('2'.repeat(5000))
    assert.deepEqual(long.events[0], { type: 'protocol-error', error: 'reply-too-long' })
    const extra = new Client().push('220 hi\r\n250 what\r\n')
    assert.deepEqual(extra.events[1], { type: 'protocol-error', error: 'unexpected-reply' })
  })

  it('takes a reply whose lines differ in the last two digits as the code of its last line', () => {
    const c = new Client().push('220-a\r\n221 b\r\n')
    assert.deepEqual(c.events[0], { type: 'greeting', reply: { code: 221, lines: ['a', 'b'] } })
  })

  it('accepts a reply line with no text (RFC 5321 §4.2, v3 #3697)', () => {
    const c = new Client().push('220\r\n')
    assert.deepEqual(c.events[0], { type: 'greeting', reply: { code: 220, lines: [''] } })
    const multi = ehlo(new Client(), 'ENHANCEDSTATUSCODES')
    multi.send({ verb: 'NOOP', argument: '' })
    multi.push('250-\r\n250\r\n')
    assert.deepEqual(multi.last(), { type: 'reply', command: 'NOOP', reply: { code: 250, lines: ['', ''] } })
  })

  it('reads enhanced codes only when offered and when the class matches', () => {
    const c = ehlo(new Client(), 'ENHANCEDSTATUSCODES')
    c.send({ verb: 'NOOP', argument: 'x' })
    c.push('250 5.0.0 mismatched class\r\n')
    assert.deepEqual(c.last(), {
      type: 'reply',
      command: 'NOOP',
      reply: { code: 250, lines: ['5.0.0 mismatched class'] },
    })
    c.send({ verb: 'EHLO', host: 'again' })
    c.push('550 5.7.1 go away\r\n')
    assert.deepEqual(c.last(), { type: 'reply', command: 'EHLO', reply: { code: 550, lines: ['5.7.1 go away'] } })
    c.send({ verb: 'VRFY', argument: 'x' })
    c.push('252 plain text\r\n')
    assert.deepEqual(c.last(), { type: 'reply', command: 'VRFY', reply: { code: 252, lines: ['plain text'] } })
  })

  it('refuses a command or AUTH response with a control character before anything is written', () => {
    const unsafe = (e: { code?: string }) => e.code === 'UNSAFE_VALUE'
    for (const c of [
      { verb: 'MAIL', from: { raw: 'a@b\r\nRSET', utf8: false }, params: {} },
      rcpt('x@y\0'),
      { verb: 'RCPT', to: { raw: 'x@y', utf8: false }, params: { NOTIFY: 'NEVER\r\nRSET' } },
      { verb: 'EHLO', host: 'me\nRSET' },
      { verb: 'VRFY', argument: 'x\ry' },
      { verb: 'UNKNOWN', name: 'XCLIENT', rest: 'NAME=a\r\nRSET' },
    ] as SmtpCommand[]) {
      const client = ehlo(new Client(), 'PIPELINING')
      assert.throws(() => client.send(MAIL, c), unsafe, JSON.stringify(c))
      assert.equal(client.take(), '')
      client.send({ verb: 'NOOP', argument: '' })
      assert.equal(client.take(), 'NOOP\r\n')
    }
    const auth = ehlo(new Client(), 'AUTH LOGIN')
    auth.send({ verb: 'AUTH', mechanism: 'LOGIN', initialResponse: null })
    auth.push('334 VXNlcm5hbWU6\r\n')
    auth.take()
    assert.throws(() => auth.submit({ type: 'auth-response', response: 'eA==\r\nRSET' }), unsafe)
    assert.equal(auth.take(), '')
  })

  it('formats every command', () => {
    const cmds: [SmtpCommand, string][] = [
      [{ verb: 'HELO', host: 'h' }, 'HELO h'],
      [
        { verb: 'RCPT', to: { raw: 'x@y', utf8: false }, params: { NOTIFY: 'NEVER', X: true } },
        'RCPT TO:<x@y> NOTIFY=NEVER X',
      ],
      [{ verb: 'BDAT', size: 3, last: true }, 'BDAT 3 LAST'],
      [{ verb: 'BDAT', size: 3, last: false }, 'BDAT 3'],
      [{ verb: 'HELP', argument: '' }, 'HELP'],
      [{ verb: 'EXPN', argument: 'list' }, 'EXPN list'],
      [{ verb: 'AUTH', mechanism: 'PLAIN', initialResponse: '=' }, 'AUTH PLAIN ='],
      [{ verb: 'UNKNOWN', name: 'XCLIENT', rest: 'ADDR=1.2.3.4' }, 'XCLIENT ADDR=1.2.3.4'],
      [{ verb: 'UNKNOWN', name: 'XFOO', rest: '' }, 'XFOO'],
      [{ verb: 'RSET' }, 'RSET'],
    ]
    for (const [c, line] of cmds) assert.equal(formatCommand(c), `${line}\r\n`)
  })
})

describe('client body framing', () => {
  it('dot-stuffs, completes the last line, and turns bare CR/LF into CRLF', async () => {
    const run = (...chunks: string[]) => bytesOf(streamOf(...chunks).pipeThrough(dotStuffer()))
    assert.equal(await run(''), '.\r\n')
    assert.equal(await run('.\r\n..\r\nx.y\r\n'), '..\r\n...\r\nx.y\r\n.\r\n')
    assert.equal(await run('no newline'), 'no newline\r\n.\r\n')
    assert.equal(await run('a\nb\rc\r', '\n.d\r'), 'a\r\nb\r\nc\r\n..d\r\n.\r\n')
    assert.equal(await run('a\r', 'b'), 'a\r\nb\r\n.\r\n')
    assert.equal(await run('a\r\n', '.', 'b\r\n'), 'a\r\n..b\r\n.\r\n')
    assert.equal(await run('smuggle\n.\r\nMAIL FROM:<x>\r\n'), 'smuggle\r\n..\r\nMAIL FROM:<x>\r\n.\r\n')
    // GHSA-55c8-h7h9-mw83: a NUL-stripping next hop must not see a lone dot
    assert.equal(await run('a\r\n\0.\r\nMAIL FROM:<x>\r\n'), 'a\r\n.\0.\r\nMAIL FROM:<x>\r\n.\r\n')
  })

  it('stuffs a chunk of many bare-LF or bare-CR lines in linear time', async () => {
    const run = (...chunks: string[]) => bytesOf(streamOf(...chunks).pipeThrough(dotStuffer()))
    assert.equal(await run('a\rb\rc\nd\ne\r\nf\r.g\n.h'), 'a\r\nb\r\nc\r\nd\r\ne\r\nf\r\n..g\r\n..h\r\n.\r\n')
    assert.equal(await run('a\nb\rc\r.d'), 'a\r\nb\r\nc\r\n..d\r\n.\r\n')
    // quadratic before: each line searched the rest of the chunk for a CR, minutes for these 6 MB (past the timeout)
    const lines = 'abcdefghi\n'.repeat(600_000)
    assert.equal(await run(lines), `${lines.replaceAll('\n', '\r\n')}.\r\n`)
  })

  it('frames BDAT and tells the engine about each chunk', async () => {
    const seen: boolean[] = []
    const out = await bytesOf(streamOf('ab', '').pipeThrough(bdatFramer((last) => seen.push(last))))
    assert.equal(out, 'BDAT 2\r\nabBDAT 0 LAST\r\n')
    assert.deepEqual(seen, [false, true])
  })
})

describe('client policy', () => {
  const tlsInfo = (verified: boolean) => ({ verified }) as never
  it('plans STARTTLS and checks the result per message (06 M9)', () => {
    const none = { mode: 'none', requireTls: false } as const
    const opp = { mode: 'opportunistic', requireTls: false } as const
    const verify = { mode: 'verify', requireTls: false } as const
    const sts = { mode: 'mta-sts', requireTls: false, mtaSts: { mode: 'enforce' } } as const
    const stsTest = { mode: 'mta-sts', requireTls: false, mtaSts: { mode: 'testing' } } as const
    const dane = { mode: 'dane', requireTls: false } as const
    const req = { mode: 'opportunistic', requireTls: true } as const
    const withTls = caps('STARTTLS')
    const plain = caps()
    assert.deepEqual(planTls(opp, withTls, null), { step: 'starttls' })
    assert.deepEqual(planTls(none, withTls, null), { step: 'proceed', report: 'cleartext' })
    assert.deepEqual(planTls(opp, plain, null), { step: 'proceed', report: 'starttls-not-supported' })
    assert.deepEqual(planTls(verify, plain, null), { step: 'fail', report: 'starttls-not-supported' })
    assert.deepEqual(planTls(stsTest, plain, null), { step: 'proceed', report: 'starttls-not-supported' })
    assert.deepEqual(planTls(opp, plain, tlsInfo(false)), { step: 'proceed', report: 'success' })
    assert.deepEqual(planTls(verify, plain, tlsInfo(false)), { step: 'fail', report: 'certificate-not-trusted' })
    assert.deepEqual(planTls(sts, plain, tlsInfo(true)), { step: 'proceed', report: 'success' })
    assert.deepEqual(planTls(stsTest, plain, tlsInfo(false)), { step: 'proceed', report: 'certificate-not-trusted' })
    assert.deepEqual(planTls(dane, plain, tlsInfo(true)), { step: 'fail', report: 'dane-required' })
    assert.deepEqual(planTls(req, plain, tlsInfo(true)), { step: 'fail', report: 'validation-failure' })
    assert.deepEqual(planTls(req, caps('REQUIRETLS'), tlsInfo(true)), { step: 'proceed', report: 'success' })
  })

  it('required: STARTTLS or no delivery, any certificate', () => {
    const required = { mode: 'required', requireTls: false } as const
    assert.deepEqual(planTls(required, caps('STARTTLS'), null), { step: 'starttls' })
    assert.deepEqual(planTls(required, caps(), null), { step: 'fail', report: 'starttls-not-supported' })
    assert.deepEqual(planTls(required, caps(), tlsInfo(false)), { step: 'proceed', report: 'success' })
  })

  it('builds MAIL and RCPT parameters for what the peer offers', () => {
    const msg = { size: 100, eightBit: true, utf8: true, requireTls: true, dsn: { ret: 'HDRS', envid: 'a+b' } } as const
    assert.deepEqual(mailParams(caps('SIZE 1000', '8BITMIME', 'SMTPUTF8', 'DSN'), msg), {
      SIZE: '100',
      BODY: '8BITMIME',
      SMTPUTF8: true,
      RET: 'HDRS',
      ENVID: 'a+2Bb',
      REQUIRETLS: true,
    })
    assert.deepEqual(mailParams(caps('SIZE'), { size: 5, eightBit: false, utf8: false, dsn: {} }), { SIZE: '5' })
    assert.deepEqual(mailParams(caps('DSN'), { size: 5, eightBit: false, utf8: false }), {})
    assert.equal((mailParams(caps('SIZE 10'), msg) as { enhanced: string }).enhanced, '5.3.4')
    assert.equal((mailParams(caps(), msg) as { enhanced: string }).enhanced, '5.6.3')
    assert.equal((mailParams(caps('8BITMIME'), msg) as { enhanced: string }).enhanced, '5.6.7')
    assert.deepEqual(
      rcptParams(caps('DSN'), { notify: ['SUCCESS', 'DELAY'], orcpt: { type: 'rfc822', address: 'a+b@c' } }),
      {
        NOTIFY: 'SUCCESS,DELAY',
        ORCPT: 'rfc822;a+2Bb@c',
      },
    )
    assert.deepEqual(rcptParams(caps('DSN'), {}), {})
    assert.deepEqual(rcptParams(caps(), { notify: ['NEVER'] }), {})
    assert.deepEqual(rcptParams(caps('DSN'), undefined), {})
  })
})

describe('client engine against the server engine', () => {
  it('delivers two pipelined messages over one session, with RSET reuse and BDAT', async () => {
    const server = new Harness()
    const client = createClientEngine({ mode: 'smtp', helo: 'me', maxReplyLines: 50 })
    const events: SmtpClientEvent[] = []
    const run = async (actions: readonly EngineAction<SmtpClientEvent>[]) => {
      for (const a of actions) {
        if (a.type === 'event') events.push(a.event)
        if (a.type === 'write') toServer(a.bytes)
        if (a.type === 'write-stream') toServer(Buffer.from(await bytesOf(a.source), 'latin1'))
      }
    }
    const toServer = (bytes: Uint8Array) => {
      const before = server.out.length
      server.push(Buffer.from(bytes))
      pending.push(server.out.slice(before))
    }
    const pending: string[] = []
    const flushReplies = async () => {
      while (pending.length) await run(client.push(Buffer.from(pending.shift() as string)))
    }
    await run(client.push(Buffer.from('220 test.local ESMTP\r\n')))
    await run(client.submit({ type: 'send', commands: [{ verb: 'EHLO', host: 'me' }] }))
    await flushReplies()
    await run(client.submit({ type: 'send', commands: [MAIL, rcpt('x@y.test'), { verb: 'DATA' }] }))
    await flushReplies()
    await run(client.submit({ type: 'data', source: streamOf('Subject: one\r\n\r\n.hi\r\n'), chunking: false }))
    await run(client.submit({ type: 'send', commands: [{ verb: 'RSET' }, MAIL, rcpt('z@y.test')] }))
    await flushReplies()
    await run(client.submit({ type: 'data', source: streamOf('two', '\r\n'), chunking: true }))
    await run(client.submit({ type: 'send', commands: [{ verb: 'QUIT' }] }))
    await flushReplies()
    const finals = events.filter((e) => e.type === 'reply' && e.command === 'DATA-END')
    assert.equal(finals.length, 2)
    assert.equal(server.ended, 2)
    assert.equal(server.body, 'Subject: one\r\n\r\n.hi\r\ntwo\r\n')
    assert.deepEqual(events.at(-1), { type: 'closed' })
  })
})
