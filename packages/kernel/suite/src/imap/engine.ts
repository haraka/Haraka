import type { CommandId, SessionId } from 'haraka/core'
import type { EngineAction, TransportEvent } from 'haraka/wire'
import type { CommandName, LiteralData, Parser, ParserState } from './ast.ts'
import { createEncoder } from './encoder/index.ts'
import { createFramer, defaultFramerLimits, type Framer, type FramerEvent, type FramerLimits } from './framer.ts'
import { createParser, type ParserOptions } from './parser/index.ts'
import type { Encoder, EncoderOptions, Response } from './responses.ts'
import type { ImapEngine, ImapEngineEvent, ImapEngineInput, ImapState } from './session.ts'

export interface ImapEngineOptions {
  /** Command ids are `<id>.<n>` (00 §3.2.14: n counts commands in the session); `bind` sets it after accept. */
  readonly id?: SessionId
  readonly framer?: Partial<FramerLimits>
  readonly parser?: ParserOptions
  readonly maxQuoted?: number
  /** RFC 9051 §5.4 leaves pre-auth timeouts to the server (08 §7: 60 s). */
  readonly preAuthMs?: number
  /** An IDLE command running this long ends with BYE (RFC 2177). */
  readonly idleMs?: number
}

type Action = EngineAction<ImapEngineEvent>

const EMPTY = new Uint8Array(0)
const CONTINUE = Buffer.from('+ Ready for literal data\r\n')
const AUTOLOGOUT = Buffer.from('* BYE Autologout; idle for too long\r\n')
const closedStream = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() })

const latin1 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.length).toString('latin1')

/** The command a partial first line names: `tag VERB` or `tag UID VERB`. */
export function verbOf(line: Uint8Array | undefined): CommandName | null {
  if (!line) return null
  const words = latin1(line).split(' ', 3)
  const verb = (words[1] === undefined ? '' : words[1].toUpperCase() === 'UID' ? (words[2] ?? '') : words[1])
    .replace(/[{~][\s\S]*$/, '')
    .toUpperCase()
  return verb ? (verb as CommandName) : null
}

/** One batch ends the outstanding command when it holds a tagged reply, a continuation or an untagged BAD/BYE. */
const ends = (r: Response) =>
  r.type === 'tagged' || r.type === 'continue' || (r.type === 'status' && (r.status === 'BAD' || r.status === 'BYE'))

/** Framer + parser + encoder as one sans-IO engine (08 §4). Commands go to the session one at a time. */
class Engine implements BindableImapEngine {
  #id: SessionId
  readonly #limits: FramerLimits
  readonly #parser: Parser
  readonly #encoder: Encoder = createEncoder()
  readonly #preAuthMs: number
  readonly #idleMs: number
  #idle = false
  #framer: Framer
  #encOpts: EncoderOptions
  #pstate: { -readonly [K in keyof ParserState]: ParserState[K] } = {
    utf8Accept: false,
    uidOnly: false,
    enabled: new Set<string>(),
    state: 'not-authenticated',
  }
  #input: Uint8Array[] = []
  #inputBytes = 0
  #lines: Uint8Array[] = []
  #literals: LiteralData[] = []
  #literal: { readonly binary: boolean; readonly size: number } | null = null
  /** The literal waiting for a decision is synchronizing: accepting it writes the `+` continuation. */
  #syncPending = false
  /** A command, literal announcement or chunk is waiting for the session. */
  #waiting: 'command' | 'decide' | 'ack' | 'hold' | null = null
  #last: CommandName | null = null
  #lastTag: string | null = null
  #n = 0
  #started = false
  #closed = false

  constructor(opts: ImapEngineOptions) {
    this.#id = opts.id ?? ('-' as SessionId)
    this.#limits = { ...defaultFramerLimits, ...opts.framer }
    this.#framer = createFramer(this.#limits)
    this.#parser = createParser(opts.parser)
    this.#encOpts = { utf8: false, rev2: false, maxQuoted: opts.maxQuoted ?? 1024 }
    this.#preAuthMs = opts.preAuthMs ?? 60_000
    this.#idleMs = opts.idleMs ?? 30 * 60_000
  }

  bind(id: SessionId): void {
    this.#id = id
  }

  get buffered(): number {
    return this.#inputBytes + this.#framer.buffered
  }

  push(bytes: Uint8Array): readonly Action[] {
    if (this.#closed) return []
    if (bytes.length) {
      this.#input.push(bytes)
      this.#inputBytes += bytes.length
    }
    return this.#run([])
  }

  submit(input: ImapEngineInput): readonly Action[] {
    if (this.#closed) return []
    const out: Action[] = []
    if (!this.#started) {
      this.#started = true
      if (this.#pstate.state === 'not-authenticated')
        out.push({ type: 'set-timer', name: 'pre-auth', ms: this.#preAuthMs })
    }
    switch (input.type) {
      case 'responses':
        this.#encode(input.responses, out)
        if (this.#waiting === 'command' && input.responses.some(ends)) {
          const last = input.responses.at(-1)
          const held =
            last?.type === 'tagged' &&
            last.status === 'OK' &&
            last.tag === this.#lastTag &&
            (this.#last === 'STARTTLS' || this.#last === 'COMPRESS' || this.#last === 'LOGOUT')
          this.#waiting = held ? 'hold' : null
        }
        return this.#run(out)
      case 'accept-literal':
        this.#decided(out, true)
        return this.#run(out)
      case 'reject-literal':
        this.#decided(out, false)
        this.#encode([input.response], out)
        return this.#run(out)
      case 'literal-ack':
        if (this.#waiting === 'ack') this.#waiting = null
        return this.#run(out)
      case 'mode': {
        this.#framer.setMode(input.mode)
        const idle = input.mode === 'idle'
        if (idle !== this.#idle)
          out.push(
            idle
              ? { type: 'set-timer', name: 'idle-command', ms: this.#idleMs }
              : { type: 'clear-timer', name: 'idle-command' },
          )
        this.#idle = idle
        return out
      }
      case 'state':
        if (this.#pstate.state === 'not-authenticated' && input.state !== 'not-authenticated')
          out.push({ type: 'clear-timer', name: 'pre-auth' })
        this.#pstate.state = input.state
        return out
      case 'enable':
        if (input.utf8Accept) {
          this.#pstate.utf8Accept = true
          this.#encOpts = { ...this.#encOpts, utf8: true }
        }
        if (input.uidOnly) this.#pstate.uidOnly = true
        if (input.rev2) this.#encOpts = { ...this.#encOpts, rev2: true }
        this.#pstate.enabled = new Set([...this.#pstate.enabled, ...(input.enabled ?? [])])
        return out
      case 'starttls':
        // RFC 9051 §6.2.1: bytes the client pipelined after STARTTLS are dropped with the plaintext framer
        this.#framer = createFramer(this.#limits)
        this.#input = []
        this.#inputBytes = 0
        out.push({ type: 'starttls' })
        if (this.#waiting === 'hold') this.#waiting = null
        return out
      case 'compress': {
        // RFC 4978 §3: after the OK the client's bytes are compressed. A client that sent its next command behind
        // COMPRESS without waiting (iOS Mail) compressed it too: those bytes go to the inflater, never the framer.
        const pending = Buffer.concat([this.#framer.take(), ...this.#input])
        this.#input = []
        this.#inputBytes = 0
        out.push({ type: 'compress', algorithm: 'deflate', ...(pending.length > 0 && { pending }) })
        if (this.#waiting === 'hold') this.#waiting = null
        return this.#run(out)
      }
      case 'logout':
        this.#closed = true
        out.push({ type: 'close' })
        return out
    }
  }

  transport(event: TransportEvent): readonly Action[] {
    if (this.#closed) return []
    switch (event.type) {
      case 'tls-established':
        return [{ type: 'event', event: { type: 'tls', tls: event.tls } }]
      case 'timer':
        if (event.name !== 'idle' && event.name !== 'pre-auth' && event.name !== 'idle-command') return []
        this.#closed = true
        return [{ type: 'write', bytes: AUTOLOGOUT }, { type: 'close' }]
      case 'eof':
        this.#closed = true
        return [{ type: 'event', event: event.error ? { type: 'closed', error: event.error } : { type: 'closed' } }]
      case 'tls-failed':
        this.#closed = true
        return [{ type: 'close' }]
      default:
        return []
    }
  }

  #encode(responses: readonly Response[], out: Action[]): void {
    let pending: Uint8Array[] = []
    const flush = () => {
      if (pending.length)
        out.push({ type: 'write', bytes: pending.length === 1 ? (pending[0] as Uint8Array) : Buffer.concat(pending) })
      pending = []
    }
    for (const r of responses) {
      for (const part of this.#encoder.encode(r, this.#encOpts)) {
        if (part instanceof Uint8Array) pending.push(part)
        else {
          flush()
          out.push({ type: 'write-stream', source: part })
        }
      }
    }
    flush()
  }

  #decided(out: Action[], accept: boolean): void {
    if (this.#waiting !== 'decide') throw new Error('no literal is waiting for a decision')
    this.#waiting = null
    if (!accept) {
      this.#framer.rejectLiteral()
      this.#lines = []
      this.#literals = []
      this.#literal = null
      return
    }
    this.#framer.acceptLiteral()
    if (this.#syncPending) out.push({ type: 'write', bytes: CONTINUE })
  }

  #run(out: Action[]): Action[] {
    let chunk: Uint8Array[] = []
    for (;;) {
      if (this.#waiting || this.#closed) break
      const next = this.#input.shift()
      if (next) this.#inputBytes -= next.length
      const events = this.#framer.push(next ?? EMPTY)
      if (!events.length) {
        if (next) continue
        break
      }
      for (const e of events) {
        if (e.type === 'literal-chunk') {
          chunk.push(e.bytes)
          if (e.final) {
            this.#literals.push({
              kind: 'streamed',
              size: this.#literal?.size ?? 0,
              binary: this.#literal?.binary ?? false,
              stream: closedStream(),
            })
            this.#literal = null
          }
          if (e.final || e === events.at(-1)) {
            this.#emit(out, {
              type: 'literal-chunk',
              bytes: chunk.length === 1 ? (chunk[0] as Uint8Array) : Buffer.concat(chunk),
              final: e.final,
            })
            chunk = []
            if (!e.final) this.#waiting = 'ack'
          }
          continue
        }
        this.#event(e, out)
      }
    }
    return out
  }

  #emit(out: Action[], event: ImapEngineEvent): void {
    out.push({ type: 'event', event })
  }

  #event(e: Exclude<FramerEvent, { type: 'literal-chunk' }>, out: Action[]): void {
    switch (e.type) {
      case 'line':
        this.#lines.push(e.bytes)
        return
      case 'literal-announced': {
        const streamed = e.size > this.#limits.streamThreshold
        this.#literal = { binary: e.binary, size: e.size }
        this.#syncPending = e.sync
        this.#waiting = 'decide'
        this.#emit(out, {
          type: 'literal-announced',
          tag: e.tag,
          command: verbOf(this.#lines[0]),
          size: e.size,
          sync: e.sync,
          binary: e.binary,
          streamed,
        })
        return
      }
      case 'literal':
        this.#literals.push({ kind: 'buffered', bytes: e.bytes, binary: this.#literal?.binary ?? false })
        this.#literal = null
        return
      case 'command-end': {
        const parsed = this.#parser.parse({ lines: this.#lines, literals: this.#literals }, this.#pstate)
        this.#lines = []
        this.#literals = []
        this.#waiting = 'command'
        if ('reason' in parsed) {
          this.#last = null
          this.#lastTag = parsed.tag
          this.#emit(out, { type: 'parse-error', error: parsed })
          return
        }
        this.#last = parsed.name
        this.#lastTag = parsed.tag
        this.#emit(out, { type: 'command', command: parsed, id: `${this.#id}.${++this.#n}` as CommandId })
        return
      }
      case 'error':
        this.#lines = []
        this.#literals = []
        this.#literal = null
        this.#waiting = 'command'
        this.#last = null
        this.#lastTag = e.tag
        this.#emit(out, { type: 'limit', error: e.reason, tag: e.tag })
        return
      case 'idle-done':
        this.#waiting = 'command'
        this.#emit(out, { type: 'idle-done' })
        return
      case 'auth-line':
        this.#waiting = 'command'
        this.#emit(out, { type: 'auth-line', response: latin1(e.bytes) })
        return
    }
  }
}

/** The driver creates the engine before the session id exists; the handler binds it on open. */
export interface BindableImapEngine extends ImapEngine {
  bind(id: SessionId): void
}

export function createImapEngine(opts: ImapEngineOptions = {}): BindableImapEngine {
  return new Engine(opts)
}

export type { ImapState }
