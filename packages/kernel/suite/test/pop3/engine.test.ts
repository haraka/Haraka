import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TlsInfo } from 'haraka/core'
import type { EngineAction } from 'haraka/wire'
import { type Pop3EngineOptions, type Pop3Event, type Pop3Input, Pop3Engine } from '../../src/pop3/engine.ts'

const OPTS: Pop3EngineOptions = { maxLine: 20, maxAuthLine: 40, preAuthMs: 1000, idleMs: 600_000 }
const GREETING: Pop3Input = { type: 'reply', reply: { ok: true, text: 'ready' } }
const TLS = { version: 'TLSv1.3' } as TlsInfo

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')

/** One line per action; events as JSON, writes as text. */
function show(a: EngineAction<Pop3Event>): string {
  switch (a.type) {
    case 'event':
      return `E ${JSON.stringify(a.event)}`
    case 'write':
      return `W ${text(a.bytes)}`
    case 'set-timer':
      return `T ${a.name} ${a.ms}`
    case 'clear-timer':
      return `C ${a.name}`
    default:
      return a.type
  }
}

/** A session stand-in: answers every event the way the input names it. */
function respond(ev: Pop3Event): Pop3Input | null {
  switch (ev.type) {
    case 'command':
      if (ev.command.name === 'AUTH') return { type: 'challenge', data: Buffer.from('go') }
      if (ev.command.name === 'STLS') return { type: 'starttls', reply: { ok: true, text: 'tls' } }
      if (ev.command.name === 'QUIT') return { type: 'close', reply: { ok: true, text: 'bye' } }
      return { type: 'reply', reply: { ok: true, text: ev.command.name } }
    case 'invalid':
      return { type: 'reply', reply: { ok: false, text: ev.error.kind } }
    case 'line-too-long':
      return { type: 'reply', reply: { ok: false, text: 'long' } }
    case 'auth-response':
      return { type: 'reply', reply: { ok: ev.response !== '*', text: `auth ${ev.response}` } }
    default:
      return null
  }
}

function drive(chunks: readonly string[], opts = OPTS): string[] {
  const engine = new Pop3Engine(opts)
  const out: string[] = []
  const perform = (actions: readonly EngineAction<Pop3Event>[]) => {
    for (const a of actions) {
      out.push(show(a))
      if (a.type !== 'event') continue
      const answer = respond(a.event)
      if (answer) perform(engine.submit(answer))
    }
  }
  perform(engine.submit(GREETING))
  for (const c of chunks) perform(engine.push(Buffer.from(c, 'latin1')))
  perform(engine.transport({ type: 'eof' }))
  return out
}

describe('Pop3Engine framing', () => {
  const script =
    'USER alice\r\nPASS a b\nstat 1\r\nXX\r\n\r\n' +
    `${'L'.repeat(30)}\r\nNOOP\r\n${'M'.repeat(21)}\r\nAUTH PLAIN\r\n${'z'.repeat(39)}\r\nAUTH X\r\n*\r\n` +
    'LIST\r\nQUIT\r\nNOOP\r\n'

  it('gives the same actions however the bytes are split', () => {
    const whole = drive([script])
    for (let i = 0; i <= script.length; i++) {
      assert.deepEqual(drive([script.slice(0, i), script.slice(i)]), whole, `split at ${i}`)
      for (let j = i; j <= script.length; j += 7)
        assert.deepEqual(drive([script.slice(0, i), script.slice(i, j), script.slice(j)]), whole, `split ${i},${j}`)
    }
    assert.deepEqual(drive([...script]), whole)
  })

  it('parses one command at a time, accepts bare LF, and enforces both line limits', () => {
    const writes = drive([script]).filter((l) => l.startsWith('W ') || l.startsWith('E {"type":"line'))
    assert.deepEqual(writes, [
      'W +OK ready\r\n',
      'W +OK USER\r\n',
      'W +OK PASS\r\n',
      'W -ERR syntax\r\n',
      'W -ERR unknown-command\r\n',
      'W -ERR unknown-command\r\n',
      'E {"type":"line-too-long"}',
      'W -ERR long\r\n',
      'W +OK NOOP\r\n',
      'E {"type":"line-too-long"}',
      'W -ERR long\r\n',
      'W + Z28=\r\n',
      `W +OK auth ${'z'.repeat(39)}\r\n`,
      'W + Z28=\r\n',
      'W -ERR auth *\r\n',
      'W +OK LIST\r\n',
      'W +OK bye\r\n',
    ])
  })

  it('a line of exactly the limit is accepted, CRLF excluded', () => {
    const ok = drive([`USER ${'u'.repeat(15)}\r\n`])
    assert.ok(ok.includes('W +OK USER\r\n'))
    const long = drive([`USER ${'u'.repeat(16)}\r\n`])
    assert.ok(long.includes('E {"type":"line-too-long"}'))
  })

  it('a too-long line in AUTH mode is reported, then the exchange line limit resets', () => {
    const out = drive([`AUTH PLAIN\r\n${'z'.repeat(41)}\r\nNOOP\r\n`])
    assert.ok(out.includes('E {"type":"line-too-long"}'))
    assert.ok(out.includes('W +OK NOOP\r\n'))
  })

  it('holds input until the greeting is out', () => {
    const engine = new Pop3Engine(OPTS)
    assert.deepEqual(engine.push(Buffer.from('NOOP\r\n')), [])
    assert.equal(engine.buffered, 6)
    const actions = engine.submit(GREETING).map(show)
    assert.deepEqual(actions, ['W +OK ready\r\n', 'T pre-auth 1000', 'E {"type":"command","command":{"name":"NOOP"}}'])
    assert.equal(engine.buffered, 0)
  })
})

describe('Pop3Engine modes', () => {
  it('STLS drops bytes pipelined in the clear and resumes after the handshake (RFC 2595 §4)', () => {
    const engine = new Pop3Engine(OPTS)
    engine.submit(GREETING)
    const [ev] = engine.push(Buffer.from('STLS\r\nUSER evil\r\n'))
    assert.deepEqual(ev && show(ev), 'E {"type":"command","command":{"name":"STLS"}}')
    const actions = engine.submit({ type: 'starttls', reply: { ok: true, text: 'go' } }).map(show)
    // the pre-auth deadline runs on through the handshake and every later command: it is set once
    assert.deepEqual(actions, ['W +OK go\r\n', 'starttls'])
    assert.equal(engine.buffered, 0)
    assert.deepEqual(engine.push(Buffer.from('USER evil2\r\n')), [])
    const after = engine.transport({ type: 'tls-established', tls: TLS }).map(show)
    assert.deepEqual(after, ['E {"type":"tls","tls":{"version":"TLSv1.3"}}'])
    assert.deepEqual(engine.push(Buffer.from('CAPA\r\n')).map(show), ['E {"type":"command","command":{"name":"CAPA"}}'])
    assert.deepEqual(engine.submit({ type: 'reply', reply: { ok: true, text: 'caps' } }).map(show), ['W +OK caps\r\n'])
  })

  it('commands do not extend the pre-auth deadline: it is armed once, at the greeting', () => {
    const engine = new Pop3Engine(OPTS)
    assert.deepEqual(engine.submit(GREETING).map(show), ['W +OK ready\r\n', 'T pre-auth 1000'])
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(engine.push(Buffer.from('NOOP\r\n')).map(show), [
        'E {"type":"command","command":{"name":"NOOP"}}',
      ])
      assert.deepEqual(engine.submit({ type: 'reply', reply: { ok: true, text: 'n' } }).map(show), ['W +OK n\r\n'])
    }
  })

  it('authenticated swaps to the autologout timer (RFC 1939 §3)', () => {
    const engine = new Pop3Engine(OPTS)
    engine.submit(GREETING)
    engine.push(Buffer.from('PASS x\r\n'))
    assert.deepEqual(engine.submit({ type: 'authenticated' }).map(show), ['C pre-auth'])
    assert.deepEqual(engine.submit({ type: 'reply', reply: { ok: true, text: 'in' } }).map(show), [
      'W +OK in\r\n',
      'T autologout 600000',
    ])
  })

  it('a timer ends the session without a reply from it', () => {
    const engine = new Pop3Engine(OPTS)
    engine.submit(GREETING)
    const actions = engine.transport({ type: 'timer', name: 'pre-auth' }).map(show)
    assert.deepEqual(actions, [
      'E {"type":"timeout","timer":"pre-auth"}',
      'W -ERR Autologout; idle for too long\r\n',
      'close',
    ])
    assert.deepEqual(engine.push(Buffer.from('NOOP\r\n')), [])
    assert.deepEqual(engine.submit(GREETING), [])
    assert.deepEqual(engine.transport({ type: 'timer', name: 'pre-auth' }), [])
    assert.deepEqual(engine.transport({ type: 'eof' }).map(show), ['C pre-auth', 'E {"type":"closed"}'])
    assert.deepEqual(engine.transport({ type: 'eof' }), [])
  })

  it('eof carries the socket error once; drained and compressed are ignored', () => {
    const engine = new Pop3Engine(OPTS)
    assert.deepEqual(engine.transport({ type: 'drained' }), [])
    assert.deepEqual(engine.transport({ type: 'compressed' }), [])
    assert.deepEqual(engine.transport({ type: 'tls-failed', error: new Error('x') }), [])
    const [, closed] = engine.transport({ type: 'eof', error: new Error('reset') })
    assert.equal(closed?.type === 'event' && closed.event.type === 'closed' && closed.event.error?.message, 'reset')
  })

  it('message input writes the status line, then the dot-stuffed stream', async () => {
    const engine = new Pop3Engine(OPTS)
    engine.submit(GREETING)
    engine.submit({ type: 'authenticated' })
    engine.push(Buffer.from('RETR 1\r\n'))
    const source = () =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(Buffer.from('H: 1\r\n\r\n.dot\r\nb2\r\n'))
          c.close()
        },
      })
    const actions = engine.submit({ type: 'message', reply: { ok: true, text: '20 octets' }, source: source() })
    assert.deepEqual(
      actions.map((a) => a.type),
      ['write', 'write-stream', 'set-timer'],
    )
    const read = async (a: EngineAction<Pop3Event> | undefined) => {
      assert.ok(a?.type === 'write-stream')
      const chunks: Uint8Array[] = []
      for await (const c of a.source) chunks.push(c)
      return text(Buffer.concat(chunks))
    }
    assert.equal(await read(actions[1]), 'H: 1\r\n\r\n..dot\r\nb2\r\n.\r\n')
    engine.push(Buffer.from('TOP 1 0\r\n'))
    const top = engine.submit({ type: 'message', reply: { ok: true, text: 'top' }, source: source(), topLines: 0 })
    assert.equal(await read(top[1]), 'H: 1\r\n\r\n.\r\n')
  })

  it('multiline input is one write', () => {
    const engine = new Pop3Engine(OPTS)
    const [w] = engine.submit({ type: 'multiline', reply: { ok: true, text: 'caps' }, lines: ['TOP'] })
    assert.equal(w && show(w), 'W +OK caps\r\nTOP\r\n.\r\n')
  })
})
