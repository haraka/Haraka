import type { TlsInfo } from 'haraka/core'
import type { Engine, EngineAction, TimerName, TransportEvent } from 'haraka/wire'
import type { Pop3Command, Pop3ParseError, Pop3Reply } from './ast.ts'
import { dotStuff, encodeChallenge, encodeMultiline, encodeReply, topLines } from './encoder.ts'
import { type ParseResult, parseCommand } from './parser.ts'

const LF = 0x0a
const CR = 0x0d
const EMPTY = Buffer.alloc(0)

/** What the engine hands the session. The engine stops parsing after each one until the session answers. */
export type Pop3Event =
  | { readonly type: 'command'; readonly command: Pop3Command }
  | { readonly type: 'invalid'; readonly error: Pop3ParseError }
  | { readonly type: 'line-too-long' }
  /** A line during AUTH (RFC 5034): base64, or `*` to cancel. */
  | { readonly type: 'auth-response'; readonly response: string }
  | { readonly type: 'tls'; readonly tls: TlsInfo }
  | { readonly type: 'timeout'; readonly timer: TimerName }
  | { readonly type: 'closed'; readonly error?: Error }

/**
 * What the session submits: one answer per `command`, `invalid`, `line-too-long` and `auth-response` event, and the
 * greeting. `tls`, `timeout` and `closed` take none; `authenticated` only swaps the timer.
 */
export type Pop3Input =
  | { readonly type: 'reply'; readonly reply: Pop3Reply }
  | { readonly type: 'multiline'; readonly reply: Pop3Reply; readonly lines: readonly string[] }
  /** RETR and TOP: the status line, then the message bytes streamed, dot-stuffed and terminated. */
  | {
      readonly type: 'message'
      readonly reply: Pop3Reply
      readonly source: ReadableStream<Uint8Array>
      readonly topLines?: number
    }
  /** A SASL challenge; the next line is an `auth-response`. */
  | { readonly type: 'challenge'; readonly data: Uint8Array }
  /** The +OK to STLS, then the handshake. */
  | { readonly type: 'starttls'; readonly reply: Pop3Reply }
  | { readonly type: 'close'; readonly reply: Pop3Reply }
  /** Switch from the pre-auth timer to the autologout timer. */
  | { readonly type: 'authenticated' }

export interface Pop3EngineOptions {
  /** Longest accepted command line, CRLF excluded. RFC 2449 §4 allows 255 octets; clients send longer. */
  readonly maxLine: number
  /** AUTH responses carry base64 SASL data, so they get their own limit. */
  readonly maxAuthLine: number
  readonly preAuthMs: number
  /** RFC 1939 §3: the autologout timer is at least 10 minutes. */
  readonly idleMs: number
}

type Mode = 'greeting' | 'command' | 'auth' | 'busy' | 'tls' | 'closed'

const PRE_AUTH: TimerName = 'pre-auth'
const AUTOLOGOUT: TimerName = 'autologout'

const utf8Strict = new TextDecoder('utf-8', { fatal: true })

/** RFC 6856 §2.2: a line that is not UTF-8 is refused, never read with replacement characters. */
function decodeLine(raw: Uint8Array): string | null {
  try {
    return utf8Strict.decode(raw)
  } catch {
    return null
  }
}

const NOT_UTF8: ParseResult = {
  ok: false,
  error: { kind: 'syntax', keyword: '', message: 'The line is not valid UTF-8' },
}

const write = (bytes: Uint8Array): EngineAction<Pop3Event> => ({ type: 'write', bytes })
const event = (e: Pop3Event): EngineAction<Pop3Event> => ({ type: 'event', event: e })

/**
 * The sans-IO POP3 engine. POP3 is strict request/response: after each line the engine waits for the session's
 * answer, so pipelined commands (RFC 2449 PIPELINING) queue in its buffer and a mode change (AUTH, STLS) applies to
 * exactly the lines after the command.
 */
export class Pop3Engine implements Engine<Pop3Input, Pop3Event> {
  readonly #opts: Pop3EngineOptions
  #buf: Buffer = EMPTY
  #mode: Mode = 'greeting'
  #discarding = false
  #timer: TimerName = PRE_AUTH
  /** The pre-auth timer runs once from the greeting: commands do not extend an unauthenticated session. */
  #preAuthArmed = false
  /** `closed` reaches the session exactly once, also after QUIT or a timeout closed the engine. */
  #eof = false

  constructor(opts: Pop3EngineOptions) {
    this.#opts = opts
  }

  get buffered(): number {
    return this.#buf.length
  }

  push(bytes: Uint8Array): readonly EngineAction<Pop3Event>[] {
    if (this.#mode === 'closed' || this.#mode === 'tls') return []
    let chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (this.#discarding) {
      const nl = chunk.indexOf(LF)
      if (nl < 0) return []
      this.#discarding = false
      chunk = chunk.subarray(nl + 1)
    }
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk
    return this.#parse()
  }

  submit(input: Pop3Input): readonly EngineAction<Pop3Event>[] {
    if (this.#mode === 'closed') return []
    switch (input.type) {
      case 'reply':
        return [write(encodeReply(input.reply)), ...this.#await('command')]
      case 'multiline':
        return [write(encodeMultiline(input.reply, input.lines)), ...this.#await('command')]
      case 'message': {
        const body = input.topLines === undefined ? input.source : input.source.pipeThrough(topLines(input.topLines))
        return [
          write(encodeReply(input.reply)),
          { type: 'write-stream', source: body.pipeThrough(dotStuff()) },
          ...this.#await('command'),
        ]
      }
      case 'challenge':
        return [write(encodeChallenge(input.data)), ...this.#await('auth')]
      case 'starttls':
        // RFC 2595 §4 / RFC 3207 §6 STARTTLS injection: bytes pipelined after STLS were sent in the clear; drop them
        this.#buf = EMPTY
        this.#mode = 'tls'
        // the pre-auth deadline keeps running through the handshake
        if (this.#timer === PRE_AUTH) return [write(encodeReply(input.reply)), { type: 'starttls' }]
        return [write(encodeReply(input.reply)), { type: 'clear-timer', name: this.#timer }, { type: 'starttls' }]
      case 'close':
        this.#mode = 'closed'
        this.#buf = EMPTY
        return [write(encodeReply(input.reply)), { type: 'clear-timer', name: this.#timer }, { type: 'close' }]
      case 'authenticated': {
        const previous = this.#timer
        this.#timer = AUTOLOGOUT
        return [{ type: 'clear-timer', name: previous }]
      }
    }
  }

  transport(ev: TransportEvent): readonly EngineAction<Pop3Event>[] {
    if (ev.type === 'eof') {
      if (this.#eof) return []
      this.#eof = true
      this.#mode = 'closed'
      this.#buf = EMPTY
      const closed: Pop3Event = ev.error ? { type: 'closed', error: ev.error } : { type: 'closed' }
      return [{ type: 'clear-timer', name: this.#timer }, event(closed)]
    }
    if (this.#mode === 'closed') return []
    switch (ev.type) {
      case 'tls-established':
        return [event({ type: 'tls', tls: ev.tls }), ...this.#await('command')]
      case 'timer':
        this.#mode = 'closed'
        this.#buf = EMPTY
        return [
          event({ type: 'timeout', timer: ev.name }),
          write(encodeReply({ ok: false, text: 'Autologout; idle for too long' })),
          { type: 'close' },
        ]
      default:
        return []
    }
  }

  #await(mode: 'command' | 'auth'): EngineAction<Pop3Event>[] {
    this.#mode = mode
    if (this.#timer === PRE_AUTH) {
      if (this.#preAuthArmed) return this.#parse()
      this.#preAuthArmed = true
      return [{ type: 'set-timer', name: PRE_AUTH, ms: this.#opts.preAuthMs }, ...this.#parse()]
    }
    return [{ type: 'set-timer', name: this.#timer, ms: this.#opts.idleMs }, ...this.#parse()]
  }

  #parse(): EngineAction<Pop3Event>[] {
    if (this.#mode !== 'command' && this.#mode !== 'auth') return []
    const limit = this.#mode === 'auth' ? this.#opts.maxAuthLine : this.#opts.maxLine
    const nl = this.#buf.indexOf(LF)
    let ev: Pop3Event
    if (nl < 0) {
      // the line may still end in CRLF: limit + 1 bytes is a full line waiting for its LF
      if (this.#buf.length <= limit + 1) return []
      this.#buf = EMPTY
      this.#discarding = true
      ev = { type: 'line-too-long' }
    } else {
      const end = nl > 0 && this.#buf[nl - 1] === CR ? nl - 1 : nl
      const raw = this.#buf.subarray(0, end)
      this.#buf = this.#buf.subarray(nl + 1)
      if (end > limit) ev = { type: 'line-too-long' }
      else if (this.#mode === 'auth') ev = { type: 'auth-response', response: raw.toString('utf8') }
      else {
        const line = decodeLine(raw)
        const parsed = line === null ? NOT_UTF8 : parseCommand(line)
        ev = parsed.ok ? { type: 'command', command: parsed.command } : { type: 'invalid', error: parsed.error }
      }
    }
    this.#mode = 'busy'
    if (this.#timer === PRE_AUTH) return [event(ev)]
    return [{ type: 'clear-timer', name: this.#timer }, event(ev)]
  }
}
