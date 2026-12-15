import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import type { TlsInfo } from 'haraka/core'
import type { EngineAction } from 'haraka/wire'
import {
  AUTH_IDLE_TIMER,
  encodeResponse,
  encodeString,
  type EngineOptions,
  ManageSieveEngine,
  type ManageSieveEvent,
  type ManageSieveInput,
} from '../../src/managesieve/index.ts'

type Action = EngineAction<ManageSieveEvent>
const b = (s: string) => Buffer.from(s)
const events = (actions: readonly Action[]) => actions.flatMap((a) => (a.type === 'event' ? [a.event] : []))
const written = (actions: readonly Action[]) =>
  Buffer.concat(actions.flatMap((a) => (a.type === 'write' ? [a.bytes] : []))).toString('latin1')
const str = (s: string) => ({ type: 'string', value: Uint8Array.from(b(s)), literal: false })
const OK: ManageSieveInput = { type: 'response', response: { status: 'OK' } }
const TLS = { version: 'TLSv1.3' } as TlsInfo

/**
 * Drives an engine like the session does: every command gets OK (AUTHENTICATE first gets one challenge), so the
 * transcript (events and written bytes) depends only on the bytes, never on how they were split.
 */
function drive(chunks: readonly Uint8Array[], opts?: Partial<EngineOptions>) {
  const engine = new ManageSieveEngine(opts)
  const evs: ManageSieveEvent[] = []
  const out: Action[] = []
  let challenged = false
  const take = (actions: readonly Action[]) => {
    out.push(...actions)
    for (const ev of events(actions)) {
      evs.push(ev)
      if (ev.type === 'command' && ev.command.name === 'AUTHENTICATE' && !challenged) {
        challenged = true
        take(engine.submit({ type: 'challenge', data: b('go') }))
      } else if (ev.type === 'command' || ev.type === 'auth-response' || ev.type === 'protocol-error')
        take(engine.submit(OK))
    }
  }
  for (const c of chunks) take(engine.push(c))
  return { evs, written: written(out), actions: out, engine }
}

const split = (bytes: Uint8Array, cuts: number[]) => {
  const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((x, y) => x - y)
  const out: Uint8Array[] = []
  let prev = 0
  for (const p of [...points, bytes.length]) {
    out.push(bytes.subarray(prev, p))
    prev = p
  }
  return out
}

const word = fc.stringMatching(/^[A-Za-z0-9_.-]{1,12}$/)
const anyText = fc.string({ unit: 'binary', maxLength: 40 })
const arg = fc.oneof(
  word,
  fc.nat({ max: 99999 }).map(String),
  anyText.map((s) => `"${s.replace(/[\\"]/g, '\\$&').replace(/[\r\n\0]/g, '')}"`),
  anyText.map((s) => `{${Buffer.byteLength(s)}+}\r\n${s}`),
  anyText.map((s) => `{${Buffer.byteLength(s)}}\r\n${s}`),
)
const line = fc.oneof(
  { weight: 8, arbitrary: fc.tuple(word, fc.array(arg, { maxLength: 4 })).map(([w, a]) => [w, ...a].join(' ')) },
  { weight: 1, arbitrary: fc.constantFrom('', '(x', '"q" x', '{5+}\r\nabcde y', '"\\x"', '{999999+}\r\n') },
)
const stream = fc
  .array(line, { maxLength: 12 })
  .map((ls) => b(`${ls.map((l) => `${l}\r\n`).join('')}AUTHENTICATE "PLAIN"\r\n"cmVzcA=="\r\nNOOP\r\n`))

describe('ManageSieve engine', () => {
  it('is chunk-invariant: the same events and bytes however the input is split', () => {
    fc.assert(
      fc.property(stream, fc.array(fc.nat(), { maxLength: 20 }), (bytes, cuts) => {
        const whole = drive([bytes], { maxLiteralBytes: 50, maxLineBytes: 200 })
        const parts = drive(split(bytes, cuts), { maxLiteralBytes: 50, maxLineBytes: 200 })
        assert.deepEqual(parts.evs, whole.evs)
        assert.equal(parts.written, whole.written)
        const bytewise = drive(
          [...bytes].map((x) => Uint8Array.of(x)),
          { maxLiteralBytes: 50, maxLineBytes: 200 },
        )
        assert.deepEqual(bytewise.evs, whole.evs)
      }),
      { numRuns: 300 },
    )
  })

  it('parses atoms, numbers, quoted strings and both literal forms; names are upper-cased', () => {
    const { evs } = drive([b('putScript "a\\"b\\\\" {3+}\r\nx\r\ny 42 {2}\r\nzz\r\n')])
    assert.deepEqual(evs, [
      {
        type: 'command',
        command: {
          name: 'PUTSCRIPT',
          args: [
            str('a"b\\'),
            { type: 'string', value: Uint8Array.from(b('x\r\n')), literal: true },
            { type: 'atom', value: 'y' },
            { type: 'number', value: 42 },
            { type: 'string', value: Uint8Array.from(b('zz')), literal: true },
          ],
        },
      },
    ])
  })

  it('accepts bare LF, ignores empty lines and refuses bad syntax with a reason', () => {
    const { evs } = drive([b('NOOP\n\r\n\r\nx "a\\q"\r\nx 99999999999\r\nx "a\0"\r\nx {3+}y\r\n"q"\r\nx (y\r\n')])
    assert.deepEqual(
      evs.map((e) => (e.type === 'protocol-error' ? e.message : e.type)),
      [
        'command',
        'bad escape in quoted string',
        'number out of range',
        'NUL or CR in quoted string',
        'bad literal',
        'expected a command name',
        'unexpected character 0x28',
      ],
    )
  })

  it('skips the bytes of a literal on a refused line, and of an oversized literal', () => {
    const { evs } = drive([b('x "unterminated {4+}\r\nNOOP\r\nPUTSCRIPT "n" {10+}\r\n0123456789 "more"\r\nNOOP\r\n')], {
      maxLiteralBytes: 5,
    })
    assert.deepEqual(
      evs.map((e) => (e.type === 'protocol-error' ? e.error : e.type === 'command' ? e.command.name : e.type)),
      ['syntax', 'literal-too-large', 'NOOP'],
    )
  })

  it('counts every literal of a command against one budget; 8 KiB before authentication', () => {
    const lit = (n: number) => `{${n}+}\r\n${'a'.repeat(n)}`
    const many = drive([b(`AUTHENTICATE "PLAIN" ${lit(5000)} ${lit(5000)}\r\nNOOP\r\n`)], {})
    assert.deepEqual(
      many.evs.map((e) => (e.type === 'protocol-error' ? e.message : e.type === 'command' ? e.command.name : e.type)),
      ['literals of 10000 octets in one command are more than 8192', 'NOOP'],
    )
    assert.equal(many.engine.buffered, 0)
    const one = drive([b(`NOOP ${lit(8193)}\r\n`)], {})
    assert.deepEqual(
      one.evs.map((e) => (e.type === 'protocol-error' ? e.message : e.type)),
      ['literal of 8193 octets is larger than 8192'],
    )
  })

  it('stops at an overlong line, in command and SASL mode', () => {
    const long = drive([b(`NOOP "${'x'.repeat(30)}"\r\nNOOP\r\n`)], { maxLineBytes: 20 })
    assert.deepEqual(
      events(long.actions).map((e) => e.type),
      ['protocol-error'],
    )
    assert.equal(long.engine.buffered, 0)
    const noLf = drive([b('x'.repeat(30))], { maxLineBytes: 20 })
    assert.deepEqual(
      noLf.evs.map((e) => e.type),
      ['protocol-error'],
    )
    assert.deepEqual(drive([b('x'.repeat(30))]).evs, [])
    // a line of exactly the limit is fine even when its LF arrives alone
    const exact = drive([b(`NOOP "${'x'.repeat(13)}"\r`), b('\n')], { maxLineBytes: 20 })
    assert.equal(exact.evs[0]?.type, 'command')
    const engine = new ManageSieveEngine({ maxLineBytes: 20 })
    events(engine.push(b('AUTHENTICATE "X"\r\n')))
    engine.submit({ type: 'challenge', data: b('') })
    assert.deepEqual(
      events(engine.push(b(`"${'x'.repeat(30)}"\r\n`))).map((e) => e.type),
      ['protocol-error'],
    )
  })

  it('holds after AUTHENTICATE until answered; SASL responses and errors; auth-idle timer', () => {
    const e = new ManageSieveEngine({ authIdleMs: 1000 })
    const first = e.push(b('AUTHENTICATE "PLAIN"\r\n"*"\r\nNOOP\r\n'))
    assert.deepEqual(
      events(first).map((x) => x.type),
      ['command'],
    )
    assert.equal(e.buffered, 11)
    const ch = e.submit({ type: 'challenge', data: b('hi') })
    assert.equal(written(ch), '"aGk="\r\n')
    assert.deepEqual(events(ch), [{ type: 'auth-response', args: [str('*')] }])
    const no = e.submit({ type: 'response', response: { status: 'NO', text: 'aborted' } })
    assert.deepEqual(
      events(no).map((x) => x.type),
      ['command'],
    )
    e.submit(OK)
    const again = e.push(b('AUTHENTICATE "PLAIN"\r\n'))
    assert.equal(events(again).length, 1)
    e.submit({ type: 'challenge', data: b('') })
    assert.deepEqual(events(e.push(b('"bad\r\n'))), [
      { type: 'protocol-error', error: 'syntax', message: 'unterminated quoted string' },
    ])
    const okAuth = e.submit(OK)
    assert.deepEqual(okAuth.at(-1), { type: 'set-timer', name: AUTH_IDLE_TIMER, ms: 1000 })
    const cmd = e.push(b('NOOP\r\n'))
    assert.deepEqual(cmd[0], { type: 'set-timer', name: AUTH_IDLE_TIMER, ms: 1000 })
    e.submit(OK)
    e.push(b('UNAUTHENTICATE\r\n'))
    const unauth = e.submit(OK)
    assert.deepEqual(unauth.slice(1), [
      { type: 'clear-timer', name: AUTH_IDLE_TIMER },
      { type: 'set-timer', name: 'pre-auth', ms: 60_000 },
    ])
    e.push(b('UNAUTHENTICATE\r\n'))
    assert.equal(e.submit({ type: 'response', response: { status: 'NO', text: 'x' } }).length, 1)
  })

  it('STARTTLS: OK upgrades and discards pipelined bytes; NO resumes; TLS is reported', () => {
    const e = new ManageSieveEngine()
    assert.equal(events(e.push(b('STARTTLS\r\nNOOP\r\n'))).length, 1)
    const no = e.submit({ type: 'response', response: { status: 'NO', text: 'later' } })
    assert.deepEqual(
      events(no).map((x) => (x.type === 'command' ? x.command.name : x.type)),
      ['NOOP'],
    )
    e.submit(OK)
    e.push(b('STARTTLS\r\nLOGOUT\r\n'))
    const up = e.submit(OK)
    assert.deepEqual(
      up.map((a) => a.type),
      ['write', 'starttls'],
    )
    assert.equal(e.buffered, 0)
    assert.deepEqual(e.transport({ type: 'tls-established', tls: TLS }), [
      { type: 'event', event: { type: 'tls', tls: TLS } },
    ])
    assert.deepEqual(e.transport({ type: 'tls-failed', error: new Error('x') }), [])
    assert.deepEqual(e.transport({ type: 'drained' }), [])
    assert.deepEqual(e.transport({ type: 'timer', name: 'idle' }), [
      { type: 'event', event: { type: 'timeout', name: 'idle' } },
    ])
  })

  it('arms the pre-auth deadline once, at the greeting, and clears it on a successful AUTHENTICATE', () => {
    const e = new ManageSieveEngine({ preAuthMs: 500 })
    const timers = (actions: readonly Action[]) =>
      actions.flatMap((a) => (a.type === 'set-timer' || a.type === 'clear-timer' ? [`${a.type} ${a.name}`] : []))
    assert.deepEqual(timers(e.submit(OK)), ['set-timer pre-auth'])
    e.push(b('NOOP\r\n'))
    assert.deepEqual(timers(e.submit(OK)), [])
    e.push(b('AUTHENTICATE "PLAIN" "eA=="\r\n'))
    assert.deepEqual(timers(e.submit(OK)), ['clear-timer pre-auth', 'set-timer auth-idle'])
  })

  it('LOGOUT ignores later input and closes after the response; BYE closes; eof', () => {
    const e = new ManageSieveEngine()
    assert.equal(events(e.push(b('LOGOUT\r\nNOOP\r\n'))).length, 1)
    assert.deepEqual(e.push(b('NOOP\r\n')), [])
    // the first output (normally the greeting) arms the pre-auth deadline
    assert.deepEqual(
      e.submit(OK).map((a) => a.type),
      ['set-timer', 'write', 'close'],
    )
    assert.deepEqual(e.submit(OK), [])
    const f = new ManageSieveEngine()
    assert.deepEqual(
      f.submit({ type: 'response', response: { status: 'BYE', text: 'idle' } }).map((a) => a.type),
      ['set-timer', 'write', 'close'],
    )
    const g = new ManageSieveEngine()
    const err = new Error('reset')
    assert.deepEqual(g.transport({ type: 'eof', error: err }), [
      { type: 'event', event: { type: 'closed', error: err } },
    ])
    assert.deepEqual(new ManageSieveEngine().transport({ type: 'eof' }), [{ type: 'event', event: { type: 'closed' } }])
    assert.deepEqual(g.submit(OK), [])
  })

  it('stops parsing at the pipelining limit and resumes on responses', () => {
    const e = new ManageSieveEngine({ maxPipelined: 2 })
    assert.equal(events(e.push(b('NOOP\r\nNOOP\r\nNOOP\r\n'))).length, 2)
    assert.equal(e.buffered, 6)
    assert.equal(events(e.submit(OK)).length, 1)
  })

  it('drops plaintext bytes pushed during STARTTLS upgrade (CVE-2011-0411) and re-arms pre-auth timer on UNAUTHENTICATE', () => {
    // 1. Plaintext command pushed AFTER STARTTLS OK is submitted (while the reply flushes before TLS takes over)
    //    must be ignored and never executed after tls-established!
    const e = new ManageSieveEngine()
    e.submit(OK) // greeting
    e.push(b('STARTTLS\r\n'))
    const up = e.submit(OK)
    assert.ok(up.some((a) => a.type === 'starttls'))
    // Attacker sends plaintext bytes before TLS handshake completes
    assert.deepEqual(e.push(b('NOOP "smuggled"\r\n')), [])
    assert.equal(e.buffered, 0, 'plaintext bytes pushed during STARTTLS upgrade must be dropped')
    const afterTls = events(e.transport({ type: 'tls-established', tls: TLS }))
    assert.deepEqual(afterTls, [{ type: 'tls', tls: TLS }], 'smuggled command must not execute after TLS established')

    // 2. UNAUTHENTICATE must re-arm the pre-auth timer so unauthenticated connections cannot sit idle forever
    const e2 = new ManageSieveEngine({ preAuthMs: 15_000, authIdleMs: 30_000 })
    e2.submit(OK) // greeting -> sets pre-auth
    e2.push(b('AUTHENTICATE "PLAIN" "AGFsaWNlAHB3"\r\n'))
    e2.submit(OK) // authenticated -> clears pre-auth, sets auth-idle
    e2.push(b('UNAUTHENTICATE\r\n'))
    const unauthActions = e2.submit(OK)
    assert.ok(
      unauthActions.some((a) => a.type === 'set-timer' && a.name === 'pre-auth' && a.ms === 15_000),
      `expected pre-auth timer re-armed on UNAUTHENTICATE, got ${JSON.stringify(unauthActions)}`,
    )
  })
})

describe('ManageSieve encoding', () => {
  it('quotes when it can, else a literal', () => {
    assert.equal(Buffer.from(encodeString('a"b\\')).toString(), '"a\\"b\\\\"')
    assert.equal(Buffer.from(encodeString('a\r\nb')).toString(), '{4}\r\na\r\nb')
    assert.equal(
      Buffer.from(encodeString('x'.repeat(1025)))
        .toString()
        .slice(0, 8),
      '{1025}\r\n',
    )
    assert.equal(Buffer.from(encodeString(Uint8Array.of(0))).toString(), '{1}\r\n\0')
    assert.equal(Buffer.from(encodeString('é')).toString(), '"é"')
  })

  it('writes response lines, codes and text', () => {
    const r = encodeResponse({
      status: 'NO',
      code: { name: 'TAG', arg: 'x y' },
      text: 'two\r\nlines',
      lines: [['a', { atom: 'ACTIVE' }], [Uint8Array.from(b('raw'))]],
    })
    assert.equal(Buffer.from(r).toString(), '"a" ACTIVE\r\n"raw"\r\nNO (TAG "x y") {10}\r\ntwo\r\nlines\r\n')
    assert.equal(
      Buffer.from(encodeResponse({ status: 'OK', code: { name: 'WARNINGS' } })).toString(),
      'OK (WARNINGS)\r\n',
    )
  })
})

describe('a literal read in small pieces', () => {
  it('copies each octet once: re-copying what was read on every piece takes minutes for 2 MiB', () => {
    const size = 2 << 20
    const e = new ManageSieveEngine({ maxLiteralBytes: size })
    e.submit(OK)
    e.push(b('AUTHENTICATE "PLAIN" "x"\r\n'))
    e.submit(OK)
    e.push(b(`PUTSCRIPT "s" {${size}+}\r\n`))
    const one = b('a')
    for (let i = 1; i < size; i++) e.push(one)
    assert.equal(e.buffered, size - 1, 'read-pressure accounting still sees the held octets')
    e.push(one)
    const [ev] = events(e.push(b('\r\n')))
    assert.equal(ev?.type === 'command' && (ev.command.args[1] as { value: Uint8Array }).value.length, size)
    assert.equal(e.buffered, 0)
  })
})
