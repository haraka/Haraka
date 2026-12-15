import type { TlsInfo } from 'haraka/core'
import type { Engine, EngineAction, TimerName, TransportEvent } from 'haraka/wire'
import { encodeResponse, encodeString, type Response } from './encode.ts'

export type Arg =
  | { readonly type: 'string'; readonly value: Uint8Array; readonly literal: boolean }
  | { readonly type: 'number'; readonly value: number }
  | { readonly type: 'atom'; readonly value: string }

export interface Command {
  /** Upper-cased (RFC 5804 §4: case-insensitive). */
  readonly name: string
  readonly args: readonly Arg[]
}

export type ProtocolError = 'syntax' | 'literal-too-large' | 'line-too-long'

export type ManageSieveEvent =
  | { readonly type: 'command'; readonly command: Command }
  /** The client's answer to a SASL challenge: one string, or `*` to abort (RFC 5804 §2.1). */
  | { readonly type: 'auth-response'; readonly args: readonly Arg[] }
  /** `syntax` and `literal-too-large` wait for a NO; `line-too-long` stops parsing and waits for a BYE. */
  | { readonly type: 'protocol-error'; readonly error: ProtocolError; readonly message: string }
  | { readonly type: 'tls'; readonly tls: TlsInfo }
  | { readonly type: 'timeout'; readonly name: TimerName }
  | { readonly type: 'closed'; readonly error?: Error }

export type ManageSieveInput =
  /** The final response to the oldest unanswered command, or unsolicited (greeting, BYE). */
  { readonly type: 'response'; readonly response: Response } | { readonly type: 'challenge'; readonly data: Uint8Array }

export interface EngineOptions {
  /** Octets of one command line, literals not counted. */
  readonly maxLineBytes: number
  readonly maxLiteralBytes: number
  /** Inactivity after authentication (RFC 5804 §1.2: at least 30 minutes). */
  readonly authIdleMs: number
  /** From the greeting to a successful AUTHENTICATE; commands do not extend it. */
  readonly preAuthMs: number
  /** Unanswered commands before parsing stops; the driver then stops reading. */
  readonly maxPipelined: number
}

export const DEFAULT_ENGINE_OPTIONS: EngineOptions = {
  maxLineBytes: 8192,
  maxLiteralBytes: 256 * 1024 + 1024,
  authIdleMs: 30 * 60_000,
  preAuthMs: 60_000,
  maxPipelined: 64,
}

export const AUTH_IDLE_TIMER = 'auth-idle'
export const PRE_AUTH_TIMER = 'pre-auth'

const EMPTY = Buffer.alloc(0)
const MAX_NUMBER = 4_294_967_295

type Token = Arg | { readonly type: 'literal'; readonly size: number }

class SyntaxProblem extends Error {}

const isAtomChar = (b: number) =>
  b > 0x20 && b < 0x7f && b !== 0x22 && b !== 0x28 && b !== 0x29 && b !== 0x7b && b !== 0x5c

/** One CRLF-terminated segment of a command: tokens, the last of which may announce a literal. */
function tokenize(seg: Buffer): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < seg.length) {
    const b = seg[i] as number
    if (b === 0x20) {
      i++
      continue
    }
    if (b === 0x22) {
      const out: number[] = []
      i++
      for (;;) {
        if (i >= seg.length) throw new SyntaxProblem('unterminated quoted string')
        const c = seg[i++] as number
        if (c === 0x22) break
        if (c === 0x00 || c === 0x0d) throw new SyntaxProblem('NUL or CR in quoted string')
        if (c === 0x5c) {
          const n = seg[i++]
          if (n !== 0x22 && n !== 0x5c) throw new SyntaxProblem('bad escape in quoted string')
          out.push(n)
        } else out.push(c)
      }
      tokens.push({ type: 'string', value: Uint8Array.from(out), literal: false })
      continue
    }
    if (b === 0x7b) {
      const m = /^\{(\d+)\+?\}$/.exec(seg.subarray(i).toString('latin1'))
      if (!m) throw new SyntaxProblem('bad literal')
      tokens.push({ type: 'literal', size: Number(m[1]) })
      break
    }
    let j = i
    while (j < seg.length && isAtomChar(seg[j] as number)) j++
    if (j === i) throw new SyntaxProblem(`unexpected character 0x${b.toString(16)}`)
    const word = seg.subarray(i, j).toString('latin1')
    if (/^\d+$/.test(word)) {
      const value = Number(word)
      if (value > MAX_NUMBER) throw new SyntaxProblem('number out of range')
      tokens.push({ type: 'number', value })
    } else tokens.push({ type: 'atom', value: word })
    i = j
  }
  return tokens
}

/** A literal announced at the end of a segment the tokenizer refused, so its bytes are still skipped. */
const trailingLiteral = (seg: Buffer) => {
  const m = /\{(\d+)\+?\}$/.exec(seg.toString('latin1'))
  return m ? Number(m[1]) : null
}

/** Literal octets one command may carry before the client has authenticated. */
export const PRE_AUTH_LITERAL_MAX = 8192

/**
 * The sans-IO ManageSieve engine (RFC 5804): CRLF lines with `{n+}` literals (also `{n}`: no continuation exists in
 * ManageSieve, so both are read the same), commands out as events, responses in. It pairs each final response with
 * the oldest unanswered command, which is how it knows when STARTTLS, AUTHENTICATE and LOGOUT complete. Parsing
 * stops behind AUTHENTICATE and STARTTLS until they are answered (RFC 5804 §2: they end a pipelined group).
 */
export class ManageSieveEngine implements Engine<ManageSieveInput, ManageSieveEvent> {
  readonly #opts: EngineOptions
  #buf: Buffer = EMPTY
  #mode: 'command' | 'sasl' = 'command'
  #hold = false
  #upgrading = false
  /** Nothing more is parsed: LOGOUT, an overlong line, eof or a BYE. */
  #done = false
  #closed = false
  #authenticated = false
  #started = false
  readonly #pending: string[] = []
  #tokens: Arg[] = []
  #lineBytes = 0
  /** Literal octets of the command being read: they count against one budget, not one literal each. */
  #literalBytes = 0
  #error: { error: ProtocolError; message: string } | null = null
  /** The literal being read; a kept one gathers its pieces in `parts` so each pushed byte is copied once. */
  #literal: { size: number; skip: boolean; parts: Uint8Array[]; held: number } | null = null

  constructor(opts: Partial<EngineOptions> = {}) {
    this.#opts = { ...DEFAULT_ENGINE_OPTIONS, ...opts }
  }

  get buffered(): number {
    return this.#buf.length + (this.#literal?.held ?? 0)
  }

  push(bytes: Uint8Array): readonly EngineAction<ManageSieveEvent>[] {
    if (this.#done || this.#upgrading) return []
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, bytes]) : Buffer.from(bytes)
    return this.#parse([])
  }

  submit(input: ManageSieveInput): readonly EngineAction<ManageSieveEvent>[] {
    if (this.#closed) return []
    if (!this.#started) {
      this.#started = true
      return [{ type: 'set-timer', name: PRE_AUTH_TIMER, ms: this.#opts.preAuthMs }, ...this.submit(input)]
    }
    if (input.type === 'challenge') {
      this.#mode = 'sasl'
      this.#hold = false
      const line = Buffer.concat([encodeString(Buffer.from(input.data).toString('base64')), Buffer.from('\r\n')])
      return this.#parse([{ type: 'write', bytes: line }])
    }
    const { response } = input
    const out: EngineAction<ManageSieveEvent>[] = [{ type: 'write', bytes: encodeResponse(response) }]
    const ok = response.status === 'OK'
    switch (this.#pending.shift()) {
      case 'STARTTLS':
        if (ok) {
          this.#buf = EMPTY
          this.#upgrading = true
          out.push({ type: 'starttls' })
          return out
        }
        this.#hold = false
        break
      case 'AUTHENTICATE':
        this.#mode = 'command'
        this.#hold = false
        if (ok) {
          this.#authenticated = true
          out.push(
            { type: 'clear-timer', name: PRE_AUTH_TIMER },
            { type: 'set-timer', name: AUTH_IDLE_TIMER, ms: this.#opts.authIdleMs },
          )
        }
        break
      case 'UNAUTHENTICATE':
        if (ok) {
          this.#authenticated = false
          out.push(
            { type: 'clear-timer', name: AUTH_IDLE_TIMER },
            { type: 'set-timer', name: PRE_AUTH_TIMER, ms: this.#opts.preAuthMs },
          )
        }
        break
      case 'LOGOUT':
        return this.#close(out)
    }
    if (response.status === 'BYE') return this.#close(out)
    return this.#parse(out)
  }

  transport(event: TransportEvent): readonly EngineAction<ManageSieveEvent>[] {
    switch (event.type) {
      case 'tls-established':
        this.#hold = false
        this.#upgrading = false
        return this.#parse([{ type: 'event', event: { type: 'tls', tls: event.tls } }])
      case 'timer':
        return [{ type: 'event', event: { type: 'timeout', name: event.name } }]
      case 'eof':
        this.#done = true
        this.#closed = true
        this.#buf = EMPTY
        return [{ type: 'event', event: event.error ? { type: 'closed', error: event.error } : { type: 'closed' } }]
      default:
        return []
    }
  }

  #close(out: EngineAction<ManageSieveEvent>[]): EngineAction<ManageSieveEvent>[] {
    this.#done = true
    this.#closed = true
    this.#buf = EMPTY
    out.push({ type: 'close' })
    return out
  }

  #parse(out: EngineAction<ManageSieveEvent>[]): EngineAction<ManageSieveEvent>[] {
    const max = this.#opts.maxLineBytes
    while (!this.#done && !this.#hold && this.#pending.length < this.#opts.maxPipelined) {
      const lit = this.#literal
      if (lit) {
        if (lit.skip) {
          const n = Math.min(lit.size, this.#buf.length)
          this.#buf = this.#buf.subarray(n)
          lit.size -= n
          if (lit.size > 0) break
        } else {
          const n = Math.min(lit.size, this.#buf.length)
          if (n) lit.parts.push(this.#buf.subarray(0, n))
          lit.held += n
          this.#buf = this.#buf.subarray(n)
          lit.size -= n
          if (lit.size > 0) break
          this.#tokens.push({ type: 'string', value: Uint8Array.from(Buffer.concat(lit.parts)), literal: true })
        }
        this.#literal = null
        continue
      }
      const lf = this.#buf.indexOf(0x0a)
      // + 1: a line of exactly the maximum may have its CR here and its LF in the next chunk
      if (lf < 0) {
        if (this.#lineBytes + this.#buf.length > max + 1) this.#overlong(out)
        break
      }
      const seg = this.#buf.subarray(0, lf > 0 && this.#buf[lf - 1] === 0x0d ? lf - 1 : lf)
      this.#buf = this.#buf.subarray(lf + 1)
      this.#lineBytes += seg.length
      if (this.#lineBytes > max) {
        this.#overlong(out)
        break
      }
      this.#segment(seg)
      if (!this.#literal) this.#endLine(out)
    }
    return out
  }

  #segment(seg: Buffer): void {
    if (this.#error) {
      const size = trailingLiteral(seg)
      if (size !== null) this.#literal = { size, skip: true, parts: [], held: 0 }
      return
    }
    let tokens: Token[]
    try {
      tokens = tokenize(seg)
    } catch (err) {
      this.#error = { error: 'syntax', message: (err as SyntaxProblem).message }
      const size = trailingLiteral(seg)
      if (size !== null) this.#literal = { size, skip: true, parts: [], held: 0 }
      return
    }
    for (const t of tokens) {
      if (t.type !== 'literal') {
        this.#tokens.push(t)
        continue
      }
      // an unauthenticated client sends only SASL data: a few KiB, not scripts
      const max = this.#authenticated
        ? this.#opts.maxLiteralBytes
        : Math.min(this.#opts.maxLiteralBytes, PRE_AUTH_LITERAL_MAX)
      if (this.#literalBytes + t.size > max) {
        this.#error = {
          error: 'literal-too-large',
          message: this.#literalBytes
            ? `literals of ${this.#literalBytes + t.size} octets in one command are more than ${max}`
            : `literal of ${t.size} octets is larger than ${max}`,
        }
        this.#literal = { size: t.size, skip: true, parts: [], held: 0 }
      } else {
        this.#literalBytes += t.size
        this.#literal = { size: t.size, skip: false, parts: [], held: 0 }
      }
    }
  }

  #endLine(out: EngineAction<ManageSieveEvent>[]): void {
    const tokens = this.#tokens
    const error = this.#error
    this.#tokens = []
    this.#error = null
    this.#lineBytes = 0
    this.#literalBytes = 0
    if (this.#mode === 'sasl') {
      this.#hold = true
      if (error) out.push({ type: 'event', event: { type: 'protocol-error', ...error } })
      else out.push({ type: 'event', event: { type: 'auth-response', args: tokens } })
      return
    }
    if (error) {
      this.#pending.push('?')
      out.push({ type: 'event', event: { type: 'protocol-error', ...error } })
      return
    }
    const [first, ...args] = tokens
    if (first === undefined) return
    if (first.type !== 'atom') {
      this.#pending.push('?')
      out.push({
        type: 'event',
        event: { type: 'protocol-error', error: 'syntax', message: 'expected a command name' },
      })
      return
    }
    const name = first.value.toUpperCase()
    this.#pending.push(name)
    if (name === 'AUTHENTICATE' || name === 'STARTTLS') this.#hold = true
    if (name === 'LOGOUT') {
      this.#done = true
      this.#buf = EMPTY
    }
    if (this.#authenticated) out.push({ type: 'set-timer', name: AUTH_IDLE_TIMER, ms: this.#opts.authIdleMs })
    out.push({ type: 'event', event: { type: 'command', command: { name, args } } })
  }

  #overlong(out: EngineAction<ManageSieveEvent>[]): void {
    this.#done = true
    this.#buf = EMPTY
    if (this.#mode === 'command') this.#pending.push('?')
    out.push({
      type: 'event',
      event: { type: 'protocol-error', error: 'line-too-long', message: `line longer than ${this.#opts.maxLineBytes}` },
    })
  }
}
