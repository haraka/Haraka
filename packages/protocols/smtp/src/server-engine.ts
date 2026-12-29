import { isAscii, isUtf8 } from 'node:buffer'
import { asciiReply, hasNonAscii } from './ascii.ts'
import type { SmtpCommand } from './commands.ts'
import type { ExtensionName, ParamRule } from './extensions.ts'
import { type CommandError, parseCommand, redact } from './parser.ts'
import { formatReply } from './reply.ts'
import type {
  ReplyThen,
  SmtpProtocolError,
  SmtpServerEngine,
  SmtpServerEvent,
  SmtpServerInput,
  SmtpServerOptions,
} from './server.ts'
import type { EngineAction, EsmtpParams, Reply, TransportEvent } from './protocol.ts'

type Action = EngineAction<SmtpServerEvent>

const CR = 0x0d
const LF = 0x0a
const DOT = 0x2e
const EMPTY = Buffer.alloc(0)
const CRLF = Buffer.from('\r\n')
const WRAP = Buffer.from('\r\n ')
const HELLO = /^(?:HELO|EHLO|LHLO)(?: |$)/i

/** RFC 4954 §4: a SASL line may be up to 12288 octets. */
export const AUTH_LINE_MAX = 12288
/** Bytes a client may pipeline after end-of-DATA before its reply; more is a flood and closes the session (v3). */
export const POST_DATA_MAX = 8192

/** RFC 2920 §3.1: only these may appear before the end of a pipelined group. */
const PIPELINABLE = new Set<SmtpCommand['verb']>(['MAIL', 'RCPT', 'RSET', 'BDAT'])
const MUST_BE_ADVERTISED: Partial<Record<SmtpCommand['verb'], ExtensionName>> = {
  STARTTLS: 'STARTTLS',
  AUTH: 'AUTH',
  BDAT: 'CHUNKING',
}

interface Transaction {
  readonly smtputf8: boolean
  readonly binary: boolean
  rcptsTried: number
  rcpts: number
  readonly domains: Set<string>
  bdat: boolean
  bdatBytes: number
}

type Pending =
  | { readonly kind: 'command'; readonly command: SmtpCommand }
  | { readonly kind: 'auth' }
  | { readonly kind: 'data-end' }
  /** The reply is held until the chunk is read; `discard` drops the chunk's bytes (refused or engine-answered). */
  | {
      kind: 'bdat'
      readonly command: SmtpCommand | null
      replies: readonly Reply[] | null
      after: ReplyThen
      discard: boolean
    }

const reply = (code: number, enhanced: CommandError['enhanced'], text: string): Reply => ({
  code,
  enhanced,
  lines: [text],
})

const defaultThen = (code: number): ReplyThen => {
  if (code === 354) return 'data'
  if (code === 334) return 'auth-continue'
  if (code === 221 || code === 421) return 'close'
  return 'command'
}

const domainOf = (raw: string): string => raw.slice(raw.lastIndexOf('@') + 1).toLowerCase()

/**
 * The sans-IO SMTP/LMTP server engine (00 §3.2.1). One command is handed to the session at a time; pipelined
 * commands wait in the buffer until the previous reply is submitted. DATA is scanned per chunk (00 §3.2.3) and handed
 * on as subarrays of the input, dot-unstuffed.
 */
export class SmtpServerEngineImpl implements SmtpServerEngine {
  readonly #opts: SmtpServerOptions
  #buf: Buffer = EMPTY
  #carry: Buffer | null = null
  #actions: Action[] = []
  #pending: Pending | null = null
  #reading: 'command' | 'auth' | 'data' | 'bdat' = 'command'
  #banner: 'none' | 'held' | 'sent' = 'none'
  #heldBanner: Reply | null = null
  #closed = false
  #tlsWait = false
  #tls = false
  #fromBacklog = false
  #earlyTalker = false
  #errors = 0

  #hello: 'HELO' | 'EHLO' | 'LHLO' | null = null
  #ext = new Map<string, string>()
  #mailRules = new Map<string, ParamRule>()
  #rcptRules = new Map<string, ParamRule>()
  #authenticated = false
  #txn: Transaction | null = null
  #transactions = 0

  // DATA scanner state
  #lineStart = true
  /** The bare CR or LF that ended the previous line, normalised to CRLF: a dot opening this line is content. */
  #normalised: number | null = null
  #lineLen = 0
  #dataBytes = 0
  #tooLarge = false
  #longLine = false
  #bdatLeft = 0
  #bdatLast = false

  constructor(opts: SmtpServerOptions) {
    this.#opts = opts
  }

  /**
   * Pipelined bytes behind a pending reply, a pipelined BDAT chunk included, stay buffered: the driver pauses reading
   * above its read high-water mark (GHSA-5qcg-jg6h-833g / v3 #3658).
   */
  get buffered(): number {
    return this.#buf.length + (this.#carry?.length ?? 0)
  }

  push(bytes: Uint8Array): readonly Action[] {
    if (this.#closed || this.#tlsWait || bytes.length === 0) return []
    const chunk = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (this.#banner !== 'sent') {
      this.#append(chunk)
      if (!this.#earlyTalker) this.#protocolError('early-talker')
      return this.#flush()
    }
    if (this.#reading === 'data' && this.#pending === null && this.#buf.length === 0) this.#data(chunk)
    else if (this.#reading === 'bdat') this.#bdat(chunk)
    else if (this.#pending?.kind === 'data-end') this.#postData(chunk)
    else this.#append(chunk)
    this.#drain()
    this.#checkBacklog()
    return this.#flush()
  }

  submit(input: SmtpServerInput): readonly Action[] {
    if (this.#closed) return []
    switch (input.type) {
      case 'banner':
        this.#sendBanner(input.reply)
        break
      case 'reply':
        this.#reply(input.reply, input.after ?? defaultThen(input.reply.code))
        break
      case 'lmtp-replies':
        this.#lmtpReplies(input.replies)
        break
      case 'extensions-changed':
        this.#reindexRules()
        break
      case 'pause-reading':
      case 'resume-reading':
        this.#actions.push({ type: input.type })
        break
    }
    this.#fromBacklog = true
    this.#drain()
    this.#fromBacklog = false
    return this.#flush()
  }

  transport(event: TransportEvent): readonly Action[] {
    if (this.#closed) return []
    switch (event.type) {
      case 'tls-established':
        this.#tlsWait = false
        this.#tls = true
        this.#resetSession()
        this.#drain()
        break
      case 'tls-failed':
        this.#close(event.error)
        break
      case 'timer':
        if (event.name === 'banner' && this.#banner === 'held') this.#writeBanner()
        else if (event.name === 'idle') {
          this.#write(reply(421, '4.4.2', 'Timeout, closing connection'))
          this.#close(new Error('idle timeout'))
        }
        break
      case 'eof':
        this.#closed = true
        this.#event(event.error ? { type: 'closed', error: event.error } : { type: 'closed' })
        break
      case 'drained':
      case 'compressed':
        break
    }
    return this.#flush()
  }

  // --- output

  #event(event: SmtpServerEvent): void {
    this.#actions.push({ type: 'event', event })
  }

  #protocolError(error: SmtpProtocolError, raw?: string): void {
    if (error === 'early-talker') this.#earlyTalker = true
    this.#event(raw === undefined ? { type: 'protocol-error', error } : { type: 'protocol-error', error, raw })
  }

  /**
   * RFC 2034 §4: a server supporting the extension codes every 2xx, 4xx and 5xx reply, whether or not the client sent
   * EHLO. `coded` false exempts the greeting and the HELO/EHLO/LHLO reply. Replies are ASCII unless `utf8` (RFC 6531
   * §3.7.4): a non-ASCII character in a reply text is written as an A-label (domains) or `\x{HEX}`.
   */
  #write(r: Reply, coded = true, utf8 = false): void {
    const enhanced =
      coded && (r.code < 300 || r.code >= 400) && this.#opts.extensions.get('ENHANCEDSTATUSCODES') !== undefined
    let bytes = Buffer.from(formatReply(r, enhanced))
    if (!utf8 && !isAscii(bytes)) bytes = Buffer.from(formatReply(asciiReply(r), enhanced))
    this.#actions.push({ type: 'write', bytes })
  }

  #close(error?: Error): void {
    this.#closed = true
    // a closed engine never parses again: release what the client sent behind the close
    this.#buf = EMPTY
    this.#carry = null
    this.#actions.push({ type: 'close' })
    this.#event(error ? { type: 'closed', error } : { type: 'closed' })
  }

  /** Merges adjacent writes of one turn into one buffer (05 §8.1 item 10). */
  #flush(): Action[] {
    const actions = this.#actions
    this.#actions = []
    let hasAdjacent = false
    for (let i = 1; i < actions.length; i++) {
      if (actions[i]?.type === 'write' && actions[i - 1]?.type === 'write') {
        hasAdjacent = true
        break
      }
    }
    if (!hasAdjacent) return actions
    const out: Action[] = []
    let writes: Uint8Array[] = []
    const flush = () => {
      if (writes.length)
        out.push({ type: 'write', bytes: writes.length === 1 ? (writes[0] as Uint8Array) : Buffer.concat(writes) })
      writes = []
    }
    for (const a of actions) {
      if (a.type === 'write') {
        writes.push(a.bytes)
        continue
      }
      flush()
      out.push(a)
    }
    flush()
    return out
  }

  // --- banner

  #sendBanner(r: Reply): void {
    if (this.#banner !== 'none') throw new Error('banner already sent')
    this.#heldBanner = r
    this.#banner = 'held'
    if (this.#opts.earlyTalkerDelayMs > 0) {
      this.#actions.push({ type: 'set-timer', name: 'banner', ms: this.#opts.earlyTalkerDelayMs })
    } else this.#writeBanner()
  }

  #writeBanner(): void {
    const r = this.#heldBanner as Reply
    this.#heldBanner = null
    this.#banner = 'sent'
    this.#write(r, false)
    // RFC 5321 §3.1: 421 closes; a 554 greeting keeps the session open to answer QUIT (v3 LOOP)
    if (r.code === 421) {
      this.#close()
      return
    }
    this.#drain()
  }

  // --- command lines

  #append(chunk: Buffer): void {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk])
  }

  #take(end: number): Buffer {
    const line = this.#buf.subarray(0, end)
    this.#buf = end >= this.#buf.length ? EMPTY : this.#buf.subarray(end)
    return line
  }

  /** RFC 2920 §3.1: bytes after a command that must end its group are an early talker (v3 flags, does not refuse). */
  #checkBacklog(): void {
    if (this.#earlyTalker || this.#buf.length === 0 || this.#closed) return
    const p = this.#pending
    if (p === null || p.kind === 'data-end' || p.kind === 'bdat') return
    if (p.kind === 'command' && this.#ext.has('PIPELINING') && PIPELINABLE.has(p.command.verb)) return
    this.#protocolError('early-talker')
  }

  #drain(): void {
    while (!this.#closed && !this.#tlsWait && this.#pending === null && this.#banner === 'sent') {
      if (this.#reading === 'data') {
        if (this.#buf.length === 0) return
        this.#data(this.#take(this.#buf.length))
        continue
      }
      const buf = this.#buf
      if (buf.length === 0) return
      if (
        this.#reading === 'command' &&
        buf[0] === 0x16 &&
        buf.length >= 3 &&
        buf[1] === 0x03 &&
        (buf[2] as number) < 5
      ) {
        this.#write(reply(501, '5.5.2', 'SSL attempted over a non-SSL socket'))
        this.#protocolError('syntax', 'TLS ClientHello')
        this.#close()
        return
      }
      const max = this.#reading === 'auth' ? AUTH_LINE_MAX : this.#opts.maxCommandLine
      const nl = buf.indexOf(LF)
      if (nl < 0 ? buf.length > max : nl + 1 > max) {
        this.#buf = EMPTY
        if (this.#reading === 'auth') {
          this.#reading = 'command'
          this.#write(reply(500, '5.5.6', 'Authentication exchange line is too long'))
          this.#protocolError('line-too-long')
          continue
        }
        // RFC 5321 §3.8: a server that closes the session answers 421
        this.#write(reply(421, '4.5.2', 'Command line too long'))
        this.#protocolError('line-too-long')
        this.#close()
        return
      }
      if (nl < 0) return
      const line = this.#take(nl + 1)
      if (this.#reading === 'auth') this.#authLine(line)
      else this.#commandLine(line)
    }
  }

  /** The line without its ending, or null after answering a bare CR, or a bare LF unless normalised (RFC 5321 §2.3.8). */
  #lineText(line: Buffer): string | null {
    const lf = line.length - 1
    const end = lf > 0 && line[lf - 1] === CR ? lf - 1 : lf
    const cr = line.indexOf(CR)
    if ((end === lf && this.#opts.bareLineEndings !== 'normalise') || (cr >= 0 && cr < end)) {
      this.#refuse(reply(500, '5.5.2', 'Line must end with CRLF'), 'bare-line-ending', line)
      return null
    }
    const body = line.subarray(0, end)
    for (let i = 0; i < body.length; i++) {
      if ((body[i] as number) < 0x80) continue
      if (this.#ext.has('SMTPUTF8') && isUtf8(body)) return body.toString('utf8')
      // as in v3, an 8-bit HELO/EHLO name is an invalid name: 501, or the address literal on submission ports
      if (HELLO.test(body.toString('latin1', 0, 5))) return body.toString(isUtf8(body) ? 'utf8' : 'latin1')
      this.#refuse(reply(501, '5.5.2', 'Syntax error (8-bit characters not allowed)'), 'non-ascii', line)
      return null
    }
    return body.toString('latin1')
  }

  #refuse(r: Reply, error: SmtpProtocolError, raw: Buffer | string): void {
    const line = typeof raw === 'string' ? raw : raw.toString('latin1').replace(/\r?\n$/, '')
    // RFC 2034 §4: no reply to HELO/EHLO/LHLO carries an enhanced code, a refusal included
    this.#write(r, !HELLO.test(line))
    this.#protocolError(error, line)
    this.#countError(r.code)
  }

  #countError(code: number): void {
    if (code < 500 || code > 504) return
    this.#errors++
    const max = this.#opts.maxErrors
    if (max > 0 && this.#errors >= max) {
      this.#write(reply(421, '4.7.0', 'Too many errors, closing connection'))
      this.#protocolError('too-many-errors')
      this.#close()
    }
  }

  #fail(e: CommandError, line: string, error: SmtpProtocolError = 'syntax'): void {
    this.#refuse(reply(e.code, e.enhanced, e.text), error, line)
  }

  #commandLine(line: Buffer): void {
    const text = this.#lineText(line)
    if (text === null) return
    // RFC 4954 §4 / v3 #3669: reject AUTH with 503 after authentication or during a mail transaction,
    // before mechanism/syntax parsing so even a bare AUTH gets 503.
    if (/^AUTH(?: |$)/i.test(text)) {
      if (this.#authenticated) {
        this.#fail(err(503, '5.5.1', 'Already authenticated'), text, 'bad-sequence')
        return
      }
      if (this.#txn && this.#ext.has('AUTH')) {
        this.#fail(err(503, '5.5.1', 'AUTH not permitted during a mail transaction'), text, 'bad-sequence')
        return
      }
      // RFC 3207 §4: a listener whose AUTH is not offered yet but STARTTLS is offers it only inside TLS
      if (!this.#ext.has('AUTH') && this.#ext.has('STARTTLS') && this.#opts.extensions.get('AUTH')) {
        this.#fail(err(530, '5.7.0', 'Must issue a STARTTLS command first'), text, 'bad-sequence')
        return
      }
    }
    let command = parseCommand(text)
    if ('error' in command) {
      const bdat = /^BDAT /i.test(text) && this.#ext.has('CHUNKING')
      this.#fail(command, text, bdat ? 'bdat-size' : 'syntax')
      // a BDAT whose size cannot be read leaves the byte stream unframed
      if (bdat && !this.#closed) this.#close()
      return
    }
    const needs = MUST_BE_ADVERTISED[command.verb]
    // STARTTLS inside TLS is not advertised, and #check refuses it
    if (needs && !this.#ext.has(needs) && !(needs === 'STARTTLS' && this.#tls)) command = unknown(text)
    const lmtp = this.#opts.mode === 'lmtp'
    if (
      (command.verb === 'LHLO') !== lmtp &&
      (command.verb === 'HELO' || command.verb === 'EHLO' || command.verb === 'LHLO')
    ) {
      if (lmtp) {
        this.#fail(err(500, '5.5.1', 'LMTP requires LHLO'), text, 'bad-sequence')
        return
      }
      command = unknown(text)
    }
    const refused = this.#check(command)
    if (refused) {
      const error = refused.code === 554 ? 'no-valid-recipients' : refused.code === 503 ? 'bad-sequence' : 'syntax'
      this.#fail(refused, text, error)
      return
    }
    if (command.verb === 'BDAT') {
      this.#startBdat(command, text)
      return
    }
    this.#pending = { kind: 'command', command }
    this.#event({ type: 'command', command, raw: redact(command, text), pipelined: this.#fromBacklog })
  }

  /** Sequence and parameter rules the engine enforces before the session sees a command. */
  #check(c: SmtpCommand): CommandError | null {
    const txn = this.#txn
    switch (c.verb) {
      case 'HELO':
      case 'EHLO':
      case 'LHLO':
        return c.invalid && !this.#opts.acceptInvalidHello
          ? err(501, '5.5.4', `${c.verb} syntax error - see RFC 5321 4.1.1.1`)
          : null
      case 'STARTTLS':
        // RFC 3207 §4.2: a client must not STARTTLS within TLS
        if (this.#tls) return err(503, '5.5.1', 'TLS already active')
        // RFC 3207 §4.2 would discard the login: TLS must not inherit one from the plaintext leg (v3 #3718)
        return this.#authenticated ? err(503, '5.5.1', 'STARTTLS not permitted after AUTH') : null
      case 'MAIL': {
        if (!this.#hello) return err(503, '5.5.1', 'Use EHLO/HELO before MAIL')
        if (txn) return err(503, '5.5.1', 'Nested MAIL command')
        const bad = this.#params(c.params, 'MAIL')
        if (bad) return bad
        const max = this.#opts.maxMessageBytes
        if (typeof c.params.SIZE === 'string' && max > 0 && Number(c.params.SIZE) > max) {
          return err(552, '5.3.4', 'Message size exceeds fixed maximum message size')
        }
        if (c.from.utf8 && c.params.SMTPUTF8 === undefined)
          return err(550, '5.6.7', 'SMTPUTF8 required for UTF-8 address')
        const mailMax = this.#opts.limits.MAILMAX
        if (mailMax !== undefined && this.#transactions >= mailMax) return err(452, '4.5.3', 'Too many transactions')
        return null
      }
      case 'RCPT': {
        if (!txn) return err(503, '5.5.1', 'Use MAIL before RCPT')
        const bad = this.#params(c.params, 'RCPT')
        if (bad) return bad
        if (c.to.utf8 && !txn.smtputf8) return err(553, '5.6.7', 'SMTPUTF8 required for UTF-8 address')
        const { RCPTMAX, RCPTDOMAINMAX } = this.#opts.limits
        // RFC 9422 §4.2: RCPTMAX counts RCPT commands, refused ones too, so refusals cannot pile up per transaction
        if (RCPTMAX !== undefined && txn.rcptsTried >= RCPTMAX) return err(452, '4.5.3', 'Too many recipients')
        const domain = domainOf(c.to.raw)
        if (RCPTDOMAINMAX !== undefined && !txn.domains.has(domain) && txn.domains.size >= RCPTDOMAINMAX) {
          return err(452, '4.5.3', 'Too many recipient domains')
        }
        return null
      }
      case 'DATA':
        if (!txn) return err(503, '5.5.1', 'MAIL required first')
        if (txn.binary || txn.bdat) return err(503, '5.5.1', 'Use BDAT for this transaction')
        if (txn.rcpts === 0) {
          return this.#pipelinedPastRejectedRcpts(txn)
            ? err(554, '5.5.1', 'No valid recipients')
            : err(503, '5.5.1', 'RCPT required first')
        }
        return null
      default:
        return null
    }
  }

  /** RFC 2920 §3.1: DATA or BDAT sent before the client could see that every RCPT failed. */
  #pipelinedPastRejectedRcpts(txn: Transaction): boolean {
    return this.#ext.has('PIPELINING') && this.#fromBacklog && txn.rcptsTried > 0
  }

  /** RFC 5321 §4.1.1.11: a parameter needs its extension advertised in this session, else 555. */
  #params(params: EsmtpParams, on: 'MAIL' | 'RCPT'): CommandError | null {
    const rules = on === 'MAIL' ? this.#mailRules : this.#rcptRules
    for (const key in params) {
      if (this.#hello === 'HELO') return err(555, '5.5.4', 'Invalid command parameters')
      const value = params[key] as string | true
      const rule = rules.get(key)
      if (!rule) {
        // a MAIL parameter may carry the name of the keyword that offers it (v3: a plugin's own capability line)
        if (on === 'MAIL' && this.#ext.has(key)) continue
        return err(555, '5.5.4', `Unsupported parameter ${key}`)
      }
      const problem = rule.validate(value)
      if (problem !== null) return err(501, '5.5.4', problem)
      if (key === 'BODY' && value !== true && value.toUpperCase() === 'BINARYMIME') {
        if (!this.#ext.has('BINARYMIME') || !this.#ext.has('CHUNKING'))
          return err(555, '5.5.4', 'BINARYMIME not offered')
      }
    }
    return null
  }

  #indexExtension(name: string): void {
    const params = this.#opts.extensions.get(name)?.params
    if (!params) return
    for (const p of params) {
      const map = p.on === 'MAIL' ? this.#mailRules : this.#rcptRules
      if (!map.has(p.name)) map.set(p.name, p)
    }
  }

  #reindexRules(): void {
    this.#mailRules.clear()
    this.#rcptRules.clear()
    for (const ext of this.#ext.keys()) this.#indexExtension(ext)
  }

  #authLine(line: Buffer): void {
    const text = this.#lineText(line)
    if (text === null) {
      this.#reading = 'command'
      return
    }
    this.#pending = { kind: 'auth' }
    this.#event({ type: 'auth-response', response: text })
  }

  // --- replies

  #reply(r: Reply, then: ReplyThen): void {
    const p = this.#pending
    if (p === null) throw new Error('no command is waiting for a reply')
    if (p.kind === 'bdat') {
      const lmtpEnd = this.#opts.mode === 'lmtp' && this.#bdatLast && p.command !== null
      this.#bdatReplies(lmtpEnd ? Array.from({ length: (this.#txn as Transaction).rcpts }, () => r) : [r], then)
      return
    }
    if (p.kind === 'data-end') {
      if (this.#opts.mode === 'lmtp') {
        this.#lmtpReplies(Array.from({ length: (this.#txn as Transaction).rcpts }, () => r))
        return
      }
      this.#endData([r], then)
      return
    }
    this.#pending = null
    if (p.kind === 'auth') {
      this.#write(r)
      this.#authResult(r.code)
      this.#after(r, then)
      return
    }
    const c = p.command
    // RFC 6531 §3.7.4.2: a VRFY answer that needs UTF-8 goes to a client that did not allow it as 252 or 550
    if (c.verb === 'VRFY' && !c.smtputf8 && r.lines.some(hasNonAscii)) {
      r = reply(252, '5.6.8', 'Cannot VRFY user (the answer needs SMTPUTF8), but will accept the message')
    }
    const ok = r.code >= 200 && r.code < 300
    switch (c.verb) {
      case 'HELO':
      case 'EHLO':
      case 'LHLO':
        this.#write(r, false)
        this.#txn = null
        this.#ext.clear()
        this.#mailRules.clear()
        this.#rcptRules.clear()
        this.#hello = ok ? c.verb : null
        if (ok && c.verb !== 'HELO') for (const line of r.lines.slice(1)) this.#advertised(line)
        this.#after(r, then)
        return
      case 'MAIL':
        if (ok) {
          this.#transactions++
          this.#tooLarge = false
          const body = c.params.BODY
          this.#txn = {
            smtputf8: c.params.SMTPUTF8 === true,
            binary: typeof body === 'string' && body.toUpperCase() === 'BINARYMIME',
            rcptsTried: 0,
            rcpts: 0,
            domains: new Set(),
            bdat: false,
            bdatBytes: 0,
          }
        }
        break
      case 'RCPT': {
        const txn = this.#txn as Transaction
        txn.rcptsTried++
        if (ok) {
          txn.rcpts++
          txn.domains.add(domainOf(c.to.raw))
        }
        break
      }
      case 'RSET':
        if (ok) this.#txn = null
        break
      case 'DATA':
        if (r.code !== 354) this.#txn = null
        break
      case 'AUTH':
        this.#authResult(r.code)
        break
      case 'UNKNOWN':
        // XCLIENT (and its kin) restart the session as a new client: its transaction and login are gone
        if (ok && /^XCLIENT$/i.test(c.name)) {
          this.#txn = null
          this.#authenticated = false
        }
        break
    }
    this.#write(r, true, this.#mayUseUtf8(c, r))
    if (c.verb === 'UNKNOWN' || c.verb === 'NOOP' || c.verb === 'HELP' || c.verb === 'VRFY' || c.verb === 'EXPN') {
      this.#countError(r.code)
    }
    this.#after(r, then)
  }

  /** RFC 6531 §3.7.4: UTF-8 only in 251 and 551 of an SMTPUTF8 transaction, and in answers to VRFY with SMTPUTF8. */
  #mayUseUtf8(c: SmtpCommand, r: Reply): boolean {
    if (c.verb === 'VRFY') return c.smtputf8 === true
    return c.verb === 'RCPT' && (r.code === 251 || r.code === 551) && this.#txn?.smtputf8 === true
  }

  #authResult(code: number): void {
    if (code === 235) this.#authenticated = true
  }

  #advertised(line: string): void {
    const space = line.indexOf(' ')
    const name = (space < 0 ? line : line.slice(0, space)).toUpperCase()
    this.#ext.set(name, space < 0 ? '' : line.slice(space + 1))
    this.#indexExtension(name)
  }

  #after(r: Reply, then: ReplyThen): void {
    if (this.#closed) return
    switch (then) {
      case 'close':
        this.#close()
        return
      case 'starttls':
        // RFC 3207 §4.2: plaintext pipelined after STARTTLS must not survive the upgrade (command injection)
        this.#buf = EMPTY
        this.#tlsWait = true
        this.#actions.push({ type: 'starttls' })
        return
      case 'data':
        this.#startData()
        return
      case 'auth-continue':
        this.#reading = r.code === 334 ? 'auth' : 'command'
        return
      case 'command':
        this.#reading = 'command'
        return
    }
  }

  #lmtpReplies(replies: readonly Reply[]): void {
    const p = this.#pending
    const bdatEnd = p?.kind === 'bdat' && this.#bdatLast && p.command !== null
    if (p?.kind !== 'data-end' && !bdatEnd) throw new Error('LMTP replies are only valid after end of data')
    const expected = (this.#txn as Transaction).rcpts
    if (replies.length !== expected) throw new Error(`LMTP needs ${expected} replies, got ${replies.length}`)
    if (bdatEnd) this.#bdatReplies(replies, 'command')
    else this.#endData(replies, 'command')
  }

  /** The final reply(s) after end of data; then GHSA-rp4q-8m6x-c43c: every line pipelined after the terminator is refused. */
  #endData(replies: readonly Reply[], then: ReplyThen): void {
    this.#pending = null
    this.#txn = null
    for (const r of replies) this.#write(r)
    const rest = this.#buf
    this.#buf = EMPTY
    let start = 0
    for (let nl = rest.indexOf(LF); nl >= 0; nl = rest.indexOf(LF, start)) {
      this.#write(reply(503, '5.5.0', 'Bad sequence of commands - pipelined after end of DATA'))
      this.#protocolError('pipelined-after-data', rest.subarray(start, nl).toString('latin1').replace(/\r$/, ''))
      start = nl + 1
    }
    this.#after(replies[replies.length - 1] as Reply, then)
  }

  #resetSession(): void {
    this.#buf = EMPTY
    this.#hello = null
    this.#ext.clear()
    this.#mailRules.clear()
    this.#rcptRules.clear()
    this.#authenticated = false
    this.#txn = null
    this.#reading = 'command'
  }

  // --- DATA

  #startData(): void {
    this.#reading = 'data'
    this.#lineStart = true
    this.#normalised = null
    this.#lineLen = 0
    this.#dataBytes = 0
    this.#tooLarge = false
    this.#longLine = false
    this.#carry = null
  }

  #emit(bytes: Buffer): void {
    if (bytes.length === 0 || this.#tooLarge) return
    this.#dataBytes += bytes.length
    const max = this.#opts.maxMessageBytes
    if (max > 0 && this.#dataBytes > max) {
      this.#tooLarge = true
      this.#protocolError('message-too-large')
      return
    }
    this.#event({ type: 'data', bytes, last: false })
  }

  #data(chunk: Buffer): void {
    let b = chunk
    if (this.#carry) {
      b = Buffer.concat([this.#carry, chunk])
      this.#carry = null
    }
    const end = this.#scan(b)
    if (end < 0) return
    this.#reading = 'command'
    this.#pending = { kind: 'data-end' }
    this.#event({ type: 'data', bytes: EMPTY, last: true })
    if (end < b.length) this.#postData(b.subarray(end))
  }

  #postData(rest: Buffer): void {
    this.#append(rest)
    if (this.#buf.length > POST_DATA_MAX) {
      this.#protocolError('bad-sequence', `${this.#buf.length} bytes pipelined after end of DATA`)
      this.#close()
    }
  }

  #refuseBareLineEnding(found: number): void {
    const what = found === CR ? 'carriage-return' : 'line-feed'
    this.#write(reply(451, '4.5.0', `Bare ${what}; see https://haraka.github.io/barelf/`))
    this.#protocolError('bare-line-ending')
    this.#close()
  }

  /**
   * Scans `b` for line rules and the terminator. Returns the offset after `CRLF.CRLF`, or -1 when more input is
   * needed. Bytes that need lookahead (a trailing CR, a line-start dot) are carried to the next chunk.
   */
  #scan(b: Buffer): number {
    const len = b.length
    // searched as a one-byte string: String#indexOf is about twice as fast per call as Buffer#indexOf, and a 5 MB
    // base64 body has ~70,000 lines (research 05 §8.3: ≤ 1 ms CPU per MB of DATA)
    const text = b.toString('latin1')
    const maxContent = this.#opts.maxDataLine - 2
    const normalise = this.#opts.bareLineEndings === 'normalise'
    let pos = 0
    let seg = 0
    let nextCr = -2
    const nul = text.indexOf('\0')
    for (;;) {
      if (this.#lineStart) {
        if (pos >= len) break
        if (b[pos] === DOT) {
          // a CR run before LF is one line end, so .<CR><CR><LF> ends DATA too; the line limit bounds the carry
          let end = pos + 1
          while (end < len && b[end] === CR && end - pos <= maxContent) end++
          if (end >= len) {
            this.#emit(b.subarray(seg, pos))
            this.#carry = Buffer.from(b.subarray(pos))
            return -1
          }
          if (b[end] === LF || end > pos + 1) {
            if (b[end] === LF && end > pos + 1 && this.#normalised === null) {
              this.#emit(b.subarray(seg, pos))
              return end + 1
            }
            // A lone dot beside a bare CR or LF ends DATA for a peer that ends lines there, and is content for a
            // CRLF-only one. Ending DATA would let a CRLF-only relay before this one smuggle a message; as content,
            // a client that meant the end would wait for a reply until it times out.
            this.#refuseBareLineEnding(b[end] !== LF ? CR : end === pos + 1 ? LF : (this.#normalised as number))
            return -1
          }
          // RFC 5321 §4.5.2: a line-start dot followed by more text loses the dot. §4.5.3.1.6: the line limit does
          // not count the removed dot.
          if (this.#normalised === null) {
            this.#emit(b.subarray(seg, pos))
            pos++
            seg = pos
          }
        }
        this.#lineStart = false
        this.#normalised = null
      }
      const nl = text.indexOf('\n', pos)
      if (nextCr !== -1 && nextCr < pos) nextCr = text.indexOf('\r', pos)
      const lineEnd = nl >= 0 ? nl - 1 : b[len - 1] === CR ? len - 1 : len
      let bare = -1
      if (nextCr >= 0 && nextCr < lineEnd) bare = nextCr
      else if (nl >= 0 && (nl === 0 || b[nl - 1] !== CR)) bare = nl
      const contentEnd = bare >= 0 ? bare : lineEnd
      // A next hop that drops NULs reads <NUL>.<CRLF> as end of DATA. NUL is legal only in BINARYMIME, which needs
      // BDAT (RFC 5322 §2.3, RFC 6152, RFC 3030).
      if (nul >= 0 && nul < contentEnd) {
        this.#write(reply(554, '5.6.0', 'NUL not allowed in message content'))
        this.#protocolError('nul-in-data')
        this.#close()
        return -1
      }
      if (this.#lineLen + contentEnd - pos > maxContent) {
        const wrapAt = pos + maxContent - this.#lineLen
        this.#emit(b.subarray(seg, wrapAt))
        this.#emit(WRAP)
        if (!this.#longLine) {
          this.#longLine = true
          this.#protocolError('line-too-long')
        }
        seg = wrapAt
        pos = wrapAt
        this.#lineLen = 1
        continue
      }
      if (bare >= 0) {
        // a run of CRs before LF is one line end, as in v3 (sSMTP with PHP 8 doubles the CR); the run counts against
        // the line limit, which also bounds the carry
        if (b[bare] === CR) {
          let run = bare + 1
          while (run < len && b[run] === CR) run++
          if (this.#lineLen + run - pos <= maxContent && (run === len || b[run] === LF)) {
            this.#emit(b.subarray(seg, bare))
            if (run === len) {
              this.#lineLen += bare - pos
              this.#carry = Buffer.from(b.subarray(bare))
              return -1
            }
            this.#emit(CRLF)
            seg = run + 1
            pos = run + 1
            this.#lineStart = true
            this.#lineLen = 0
            continue
          }
        }
        if (!normalise) {
          this.#refuseBareLineEnding(b[bare] as number)
          return -1
        }
        this.#emit(b.subarray(seg, bare))
        this.#emit(CRLF)
        seg = bare + 1
        pos = bare + 1
        this.#lineStart = true
        this.#normalised = b[bare] as number
        this.#lineLen = 0
        continue
      }
      if (nl < 0) {
        this.#lineLen += contentEnd - pos
        this.#emit(b.subarray(seg, contentEnd))
        if (contentEnd < len) this.#carry = Buffer.from(b.subarray(contentEnd))
        return -1
      }
      pos = nl + 1
      this.#lineLen = 0
      this.#lineStart = true
    }
    this.#emit(b.subarray(seg, len))
    return -1
  }

  // --- BDAT (RFC 3030)

  /** The BDAT event comes first; its reply is written once the chunk is read (RFC 3030 §2). */
  #startBdat(c: SmtpCommand & { verb: 'BDAT' }, text: string): void {
    const txn = this.#txn
    const refused = !txn
      ? err(503, '5.5.1', 'MAIL required first')
      : txn.rcpts === 0
        ? err(503, '5.5.1', 'RCPT required first')
        : null
    this.#bdatLeft = c.size
    this.#bdatLast = c.last
    this.#reading = 'bdat'
    if (refused) {
      const r = reply(refused.code, refused.enhanced, refused.text)
      this.#pending = { kind: 'bdat', command: null, replies: [r], after: 'command', discard: true }
      this.#protocolError(txn && this.#pipelinedPastRejectedRcpts(txn) ? 'no-valid-recipients' : 'bad-sequence', text)
    } else {
      ;(txn as Transaction).bdat = true
      this.#pending = { kind: 'bdat', command: c, replies: null, after: 'command', discard: false }
      this.#event({ type: 'command', command: c, raw: text, pipelined: this.#fromBacklog })
    }
    this.#bdat(this.#take(this.#buf.length))
  }

  #bdat(chunk: Buffer): void {
    const p = this.#pending as Pending & { kind: 'bdat' }
    const n = Math.min(this.#bdatLeft, chunk.length)
    this.#bdatLeft -= n
    if (!p.discard && n > 0) {
      const txn = this.#txn as Transaction
      txn.bdatBytes += n
      const max = this.#opts.maxMessageBytes
      if (this.#tooLarge || (max > 0 && txn.bdatBytes > max)) {
        if (!this.#tooLarge) this.#protocolError('message-too-large')
        this.#tooLarge = true
      } else this.#event({ type: 'data', bytes: n === chunk.length ? chunk : chunk.subarray(0, n), last: false })
    }
    if (this.#bdatLeft > 0) return
    this.#reading = 'command'
    if (!p.discard && this.#bdatLast) this.#event({ type: 'data', bytes: EMPTY, last: true })
    if (n < chunk.length) this.#append(chunk.subarray(n))
    if (p.replies) this.#finishBdat(p.replies, p.after)
  }

  #bdatReplies(replies: readonly Reply[], then: ReplyThen): void {
    const p = this.#pending as Pending & { kind: 'bdat' }
    p.replies = replies
    p.after = then
    if (replies.some((r) => r.code >= 300)) p.discard = true
    if (this.#reading !== 'bdat') this.#finishBdat(replies, then)
  }

  #finishBdat(replies: readonly Reply[], then: ReplyThen): void {
    const p = this.#pending as Pending & { kind: 'bdat' }
    this.#pending = null
    for (const r of replies) this.#write(r)
    if (this.#bdatLast && p.command !== null) this.#txn = null
    this.#after(replies[replies.length - 1] as Reply, then)
  }
}

const err = (code: number, enhanced: CommandError['enhanced'], text: string): CommandError => ({
  error: true,
  code,
  enhanced,
  text,
})

const unknown = (line: string): SmtpCommand => {
  const space = line.indexOf(' ')
  return {
    verb: 'UNKNOWN',
    name: space < 0 ? line : line.slice(0, space),
    rest: space < 0 ? '' : line.slice(space + 1),
  }
}

export const createServerEngine = (opts: SmtpServerOptions): SmtpServerEngine => new SmtpServerEngineImpl(opts)
