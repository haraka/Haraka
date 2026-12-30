import type { SmtpClientEngine, SmtpClientEvent, SmtpClientInput, SmtpClientOptions } from './client.ts'
import type { SmtpCommand } from './commands.ts'
import type { PeerCapabilities } from './extensions.ts'
import {
  assertLineSafe,
  type EngineAction,
  type EnhancedStatus,
  type EsmtpParams,
  type Reply,
  type TransportEvent,
} from './protocol.ts'

type Action = EngineAction<SmtpClientEvent>
type Expect = SmtpCommand['verb'] | 'GREETING' | 'DATA-END' | 'AUTH-STEP'

const LF = 0x0a
const CR = 0x0d
const DOT = 0x2e
const NUL = 0x00
const EMPTY = Buffer.alloc(0)
const NL = Buffer.from('\n')
const CRLF = Buffer.from('\r\n')
const DOT_BUF = Buffer.from('.')
const TERMINATOR = Buffer.from('.\r\n')
/** An unterminated or single reply line longer than this is not SMTP (RFC 5321 §4.5.3.1.5 allows 512). */
export const REPLY_LINE_MAX = 4096
/** Total UTF-8 byte cap for one multi-line SMTP reply (v3 #3671). */
export const REPLY_BYTES_MAX = 64 * 1024
/** RFC 5321 §4.2: the text after the code is optional. */
const REPLY_LINE = /^(\d{3})(?:([ -])(.*))?$/
const ENHANCED = /^([245]\.\d{1,3}\.\d{1,3}) +/
const PIPELINABLE = new Set<SmtpCommand['verb']>(['MAIL', 'RCPT', 'RSET'])

const params = (p: EsmtpParams): string =>
  Object.entries(p)
    .map(([k, v]) => (v === true ? ` ${k}` : ` ${k}=${v}`))
    .join('')

/**
 * The wire form of a command, CRLF included. Throws `UNSAFE_VALUE` when an address, parameter or argument holds a
 * control character: a CR or LF would start a second command at the peer.
 */
export function formatCommand(c: SmtpCommand): string {
  return `${assertLineSafe(commandLine(c), 'SMTP command')}\r\n`
}

function commandLine(c: SmtpCommand): string {
  switch (c.verb) {
    case 'HELO':
    case 'EHLO':
    case 'LHLO':
      return `${c.verb} ${c.host}`
    case 'MAIL':
      return `MAIL FROM:<${c.from.raw}>${params(c.params)}`
    case 'RCPT':
      return `RCPT TO:<${c.to.raw}>${params(c.params)}`
    case 'BDAT':
      return `BDAT ${c.size}${c.last ? ' LAST' : ''}`
    case 'NOOP':
    case 'HELP':
    case 'VRFY':
    case 'EXPN':
      return c.argument === '' ? `${c.verb}` : `${c.verb} ${c.argument}`
    case 'AUTH':
      return c.initialResponse === null ? `AUTH ${c.mechanism}` : `AUTH ${c.mechanism} ${c.initialResponse}`
    case 'UNKNOWN':
      return c.rest === '' ? `${c.name}` : `${c.name} ${c.rest}`
    default:
      return `${c.verb}`
  }
}

/** EHLO keywords after the greeting line, upper-cased (RFC 5321 §2.4), values split on whitespace. */
export function parseCapabilities(reply: Reply): PeerCapabilities {
  const caps = new Map<string, readonly string[]>()
  for (const line of reply.lines.slice(1)) {
    const [name = '', ...values] = line.trim().split(/\s+/)
    if (name !== '') caps.set(name.toUpperCase(), values)
  }
  return caps
}

/**
 * Dot-stuffs a message for DATA (RFC 5321 §4.5.2) and appends the terminator. Bare CR and bare LF become CRLF, so a
 * relayed message can never carry a smuggled `<LF>.<CRLF>` to the next hop. A line starting with NUL is stuffed too:
 * a next hop that drops NULs would read `<NUL>.<CRLF>` as the end of DATA, and one that does not drops the added dot.
 */
export function dotStuffer(): TransformStream<Uint8Array, Uint8Array> {
  let lineStart = true
  let pendingCr = false
  return new TransformStream({
    transform(chunk, controller) {
      const b = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      const len = b.length
      let i = 0
      let seg = 0
      // the next LF and CR at or after `i`, -1 for none left: each found once per chunk, as a chunk can hold a whole
      // message of bare-LF lines
      let nl = -2
      let cr = -2
      const flush = (end: number) => {
        if (end > seg) controller.enqueue(b.subarray(seg, end))
      }
      if (pendingCr) {
        pendingCr = false
        lineStart = true
        if (b[0] === LF) i = 1
        else controller.enqueue(NL)
      }
      while (i < len) {
        if (lineStart) {
          lineStart = false
          if (b[i] === DOT || b[i] === NUL) {
            flush(i)
            controller.enqueue(DOT_BUF)
            seg = i
          }
        }
        if (nl !== -1 && nl < i) nl = b.indexOf(LF, i)
        if (cr !== -1 && cr < i) cr = b.indexOf(CR, i)
        if (cr >= 0 && (nl < 0 || cr < nl)) {
          if (cr === len - 1) {
            pendingCr = true
            break
          }
          lineStart = true
          if (b[cr + 1] === LF) {
            i = cr + 2
            continue
          }
          flush(cr + 1)
          controller.enqueue(NL)
          seg = i = cr + 1
          continue
        }
        if (nl < 0) break
        flush(nl)
        controller.enqueue(CRLF)
        seg = i = nl + 1
        lineStart = true
      }
      flush(len)
    },
    flush(controller) {
      if (pendingCr) controller.enqueue(NL)
      else if (!lineStart) controller.enqueue(CRLF)
      controller.enqueue(TERMINATOR)
    },
  })
}

/** RFC 3030 framing: each chunk becomes `BDAT n` + bytes, then `BDAT 0 LAST`. `onChunk` runs before each BDAT is written. */
export function bdatFramer(onChunk: (last: boolean) => void): TransformStream<Uint8Array, Uint8Array> {
  return new TransformStream({
    transform(chunk, controller) {
      if (chunk.byteLength === 0) return
      onChunk(false)
      controller.enqueue(Buffer.from(`BDAT ${chunk.byteLength}\r\n`))
      controller.enqueue(chunk)
    },
    flush(controller) {
      onChunk(true)
      controller.enqueue(Buffer.from('BDAT 0 LAST\r\n'))
    },
  })
}

/**
 * The sans-IO SMTP/LMTP client engine (00 §3.2.8): one state machine for outbound delivery, smtp_forward and LMTP to
 * a store. It writes commands, pipelines them when the peer offers PIPELINING (RFC 2920), matches each reply to the
 * command it answers, frames DATA or BDAT, and reads enhanced status codes when ENHANCEDSTATUSCODES was offered.
 * Connection reuse is the session sending RSET (or a new MAIL) after a transaction.
 */
export class SmtpClientEngineImpl implements SmtpClientEngine {
  readonly #opts: SmtpClientOptions
  #buf: Buffer = EMPTY
  #lines: string[] = []
  #replyBytes = 0
  #actions: Action[] = []
  #expect: Expect[] = ['GREETING']
  #waiting: SmtpCommand[] = []
  #caps: PeerCapabilities = new Map()
  #dataReady = false
  #accepted = 0
  #lmtpReplies: Reply[] = []
  #closed = false
  #tlsWait = false
  /** Message bytes are on their way: later commands wait for the final reply, so replies stay in order. */
  #streaming = false

  constructor(opts: SmtpClientOptions) {
    this.#opts = opts
  }

  get buffered(): number {
    return this.#buf.length
  }

  /** The capabilities of the last EHLO/LHLO; empty before it and after STARTTLS. */
  get capabilities(): PeerCapabilities {
    return this.#caps
  }

  get pendingLmtpReplies(): readonly Reply[] {
    return this.#lmtpReplies
  }

  push(bytes: Uint8Array): readonly Action[] {
    if (this.#closed || this.#tlsWait) return []
    const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk
    let start = 0
    for (
      let nl = this.#buf.indexOf(LF);
      nl >= 0 && !this.#closed && !this.#tlsWait;
      nl = this.#buf.indexOf(LF, start)
    ) {
      if (nl - start > REPLY_LINE_MAX) {
        this.#fail('reply-too-long')
        break
      }
      this.#line(this.#buf.subarray(start, nl).toString('utf8').replace(/\r$/, ''))
      start = nl + 1
    }
    this.#buf = this.#closed || this.#tlsWait ? EMPTY : this.#buf.subarray(start)
    if (this.#buf.length > REPLY_LINE_MAX) this.#fail('reply-too-long')
    return this.#flush()
  }

  submit(input: SmtpClientInput): readonly Action[] {
    if (this.#closed) return []
    switch (input.type) {
      case 'send':
        // formatted ahead of the queue, so an unsafe command throws before the engine's state changes
        for (const c of input.commands) formatCommand(c)
        this.#send(input.commands)
        break
      case 'data':
        this.#data(input.source, input.chunking)
        break
      case 'auth-response':
        this.#write(`${assertLineSafe(input.response, 'AUTH response')}\r\n`)
        this.#expect.push('AUTH-STEP')
        break
    }
    return this.#flush()
  }

  transport(event: TransportEvent): readonly Action[] {
    if (this.#closed) return []
    switch (event.type) {
      case 'tls-established':
        this.#tlsWait = false
        this.#caps = new Map()
        this.#event({ type: 'tls-established', tls: event.tls })
        break
      case 'tls-failed':
        this.#closed = true
        this.#actions.push({ type: 'close' })
        this.#event({ type: 'closed', error: event.error })
        break
      case 'timer':
        if (event.name === 'idle') {
          this.#flushPartialLmtp()
          this.#closed = true
          this.#actions.push({ type: 'close' })
          this.#event({ type: 'closed', error: new Error('idle timeout') })
        }
        break
      case 'eof':
        this.#flushPartialLmtp()
        this.#closed = true
        this.#event(event.error ? { type: 'closed', error: event.error } : { type: 'closed' })
        break
      default:
        break
    }
    return this.#flush()
  }

  #event(event: SmtpClientEvent): void {
    this.#actions.push({ type: 'event', event })
  }

  #write(text: string): void {
    this.#actions.push({ type: 'write', bytes: Buffer.from(text) })
  }

  #flush(): Action[] {
    const out = this.#actions
    this.#actions = []
    return out
  }

  #flushPartialLmtp(): void {
    if (this.#lmtpReplies.length === 0) return
    const replies = this.#lmtpReplies
    this.#lmtpReplies = []
    this.#event({ type: 'lmtp-replies', replies })
  }

  #fail(error: 'bad-reply' | 'reply-too-long' | 'unexpected-reply'): void {
    this.#flushPartialLmtp()
    this.#event({ type: 'protocol-error', error })
    this.#closed = true
    this.#actions.push({ type: 'close' })
    this.#event({ type: 'closed', error: new Error(`SMTP ${error}`) })
  }

  /** Without PIPELINING each command waits for the previous reply; with it, a group goes out in one write. */
  #send(commands: readonly SmtpCommand[]): void {
    this.#waiting.push(...commands)
    this.#pump()
  }

  #pump(): void {
    // after a 354 the body goes first; while it is sent, replies must stay in order
    if (this.#streaming || this.#dataReady) return
    const pipelining = this.#caps.has('PIPELINING')
    let out = ''
    while (this.#waiting.length && (this.#expect.length === 0 || (pipelining && this.#canFollow()))) {
      const c = this.#waiting.shift() as SmtpCommand
      if (c.verb === 'MAIL' || c.verb === 'RSET') {
        this.#accepted = 0
        this.#lmtpReplies = []
      }
      this.#expect.push(c.verb)
      out += formatCommand(c)
    }
    if (out) this.#write(out)
  }

  /** RFC 2920 §3.1: a command may follow unanswered ones only while all of those are MAIL, RCPT or RSET. */
  #canFollow(): boolean {
    return this.#expect.every((e) => PIPELINABLE.has(e as SmtpCommand['verb']))
  }

  #data(source: ReadableStream<Uint8Array>, chunking: boolean): void {
    if (chunking) {
      if (!this.#caps.has('CHUNKING') || !this.#caps.has('PIPELINING')) {
        throw new Error('BDAT needs the peer to offer CHUNKING and PIPELINING')
      }
      this.#streaming = true
      const framed = source.pipeThrough(bdatFramer((last) => this.#expect.push(last ? 'DATA-END' : 'BDAT')))
      this.#actions.push({ type: 'write-stream', source: framed })
      return
    }
    if (!this.#dataReady) throw new Error('DATA has not been answered 354')
    this.#dataReady = false
    this.#streaming = true
    this.#expect.push('DATA-END')
    this.#actions.push({ type: 'write-stream', source: source.pipeThrough(dotStuffer()) })
  }

  #line(line: string): void {
    const m = REPLY_LINE.exec(line)
    if (!m) {
      this.#fail('bad-reply')
      return
    }
    // RFC 5321 §4.2.1 binds servers to one code per reply; a client that rejected `250-` then `251` would retry a message
    // the peer took. A line that turns refusal into acceptance (or the reverse) still fails.
    if (this.#lines.length && this.#lines[0]?.[0] !== m[1]?.[0]) {
      this.#fail('bad-reply')
      return
    }
    this.#lines.push(line)
    this.#replyBytes += Buffer.byteLength(line, 'utf8')
    if (this.#lines.length > this.#opts.maxReplyLines || this.#replyBytes > REPLY_BYTES_MAX) {
      this.#fail('reply-too-long')
      return
    }
    if (m[2] === '-') return
    const lines = this.#lines
    this.#lines = []
    this.#replyBytes = 0
    this.#reply(
      Number(m[1]),
      lines.map((l) => l.slice(4)),
    )
  }

  #reply(code: number, texts: string[]): void {
    const expected = this.#expect.shift()
    if (expected === undefined) {
      this.#fail('unexpected-reply')
      return
    }
    const reply = this.#parse(code, texts, expected)
    const ok = code >= 200 && code < 300
    switch (expected) {
      case 'GREETING':
        this.#event({ type: 'greeting', reply })
        break
      case 'EHLO':
      case 'LHLO':
        if (ok) {
          this.#caps = parseCapabilities(reply)
          this.#event({ type: 'capabilities', capabilities: this.#caps, reply })
        } else this.#event({ type: 'reply', command: expected, reply })
        break
      case 'AUTH':
      case 'AUTH-STEP':
        if (code === 334) {
          this.#event({ type: 'auth-challenge', challenge: reply.lines.join('') })
        } else this.#event({ type: 'reply', command: 'AUTH', reply })
        break
      case 'DATA':
        this.#dataReady = code === 354
        this.#event({ type: 'reply', command: 'DATA', reply })
        break
      case 'DATA-END':
        this.#streaming = false
        if (this.#opts.mode === 'lmtp' && this.#accepted > 0) {
          this.#lmtpReply(reply)
          return
        }
        this.#event({ type: 'reply', command: 'DATA-END', reply })
        break
      default:
        if (expected === 'RCPT' && ok) this.#accepted++
        this.#event({ type: 'reply', command: expected, reply })
        if (expected === 'STARTTLS' && code === 220) {
          this.#tlsWait = true
          this.#waiting = []
          this.#actions.push({ type: 'starttls' })
        }
        if (expected === 'QUIT' || code === 421) {
          this.#closed = true
          this.#actions.push({ type: 'close' })
          this.#event({ type: 'closed' })
        }
    }
    if (!this.#closed && !this.#tlsWait) this.#pump()
  }

  /** RFC 2033 §4.2: one reply per accepted recipient, in RCPT order. */
  #lmtpReply(reply: Reply): void {
    this.#lmtpReplies.push(reply)
    if (this.#lmtpReplies.length < this.#accepted) {
      this.#expect.unshift('DATA-END')
      return
    }
    const replies = this.#lmtpReplies
    this.#lmtpReplies = []
    this.#event({ type: 'lmtp-replies', replies })
    this.#pump()
  }

  /** RFC 2034: enhanced codes are read only after the peer offered them, never from the greeting or EHLO reply. */
  #parse(code: number, texts: string[], expected: Expect): Reply {
    if (
      !this.#caps.has('ENHANCEDSTATUSCODES') ||
      expected === 'GREETING' ||
      expected === 'EHLO' ||
      expected === 'LHLO'
    ) {
      return { code, lines: texts }
    }
    const m = ENHANCED.exec(texts[0] as string)
    if (!m || (m[1] as string)[0] !== String(code)[0]) return { code, lines: texts }
    const enhanced = m[1] as EnhancedStatus
    return { code, enhanced, lines: texts.map((t) => t.replace(ENHANCED, '')) }
  }
}

export const createClientEngine = (opts: SmtpClientOptions): SmtpClientEngine => new SmtpClientEngineImpl(opts)
