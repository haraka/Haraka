import {
  advertise,
  auth,
  binaryMime,
  chunking,
  createExtensionRegistry,
  createServerEngine,
  deliverBy,
  dsn,
  eightBitMime,
  enhancedStatusCodes,
  limits,
  mtPriority,
  pipelining,
  requireTls,
  size,
  smtpUtf8,
  starttls,
} from '../src/index.ts'
import type {
  AdvertiseSession,
  EngineAction,
  Reply,
  SmtpServerEngine,
  SmtpServerEvent,
  SmtpServerInput,
  SmtpServerOptions,
  TlsInfo,
} from '../src/index.ts'

export const registry = createExtensionRegistry([
  pipelining,
  size(1_000_000),
  eightBitMime,
  smtpUtf8,
  enhancedStatusCodes,
  dsn,
  starttls,
  auth(() => ['PLAIN', 'LOGIN']),
  chunking,
  binaryMime,
  requireTls,
  limits({ RCPTMAX: 100 }),
  deliverBy(60),
  mtPriority,
])

export const plainSession: AdvertiseSession = { tls: null, remote: { ip: '192.0.2.1' } }
export const tlsSession: AdvertiseSession = { tls: {} as TlsInfo, remote: { ip: '192.0.2.1' } }
export const ehloLines = (session: AdvertiseSession = plainSession) => advertise(registry, session)

export function options(over: Partial<SmtpServerOptions> = {}): SmtpServerOptions {
  return {
    mode: 'smtp',
    extensions: registry,
    maxCommandLine: 512,
    maxDataLine: 1000,
    maxMessageBytes: 1_000_000,
    maxErrors: 0,
    limits: {},
    bareLineEndings: 'reject',
    earlyTalkerDelayMs: 0,
    ...over,
  }
}

export const r = (code: number, text: string | string[], enhanced?: Reply['enhanced']): Reply =>
  enhanced
    ? { code, enhanced, lines: typeof text === 'string' ? [text] : text }
    : { code, lines: typeof text === 'string' ? [text] : text }

export type Responder = (ev: SmtpServerEvent, h: Harness) => SmtpServerInput | null | undefined

/** A session that accepts everything, the way a static accept policy would. */
export const acceptAll: Responder = (ev, h) => {
  if (ev.type === 'data' && ev.last) {
    if (h.lmtp) return { type: 'lmtp-replies', replies: h.rcpts.map((x) => r(250, `2.1.5 ${x} delivered`)) }
    return { type: 'reply', reply: r(250, 'Message queued', '2.0.0') }
  }
  if (ev.type === 'auth-response') return { type: 'reply', reply: r(235, 'Authenticated', '2.7.0') }
  if (ev.type !== 'command') return null
  const c = ev.command
  switch (c.verb) {
    case 'EHLO':
    case 'LHLO':
      return { type: 'reply', reply: r(250, ['test.local Hello', ...ehloLines(h.tls ? tlsSession : plainSession)]) }
    case 'HELO':
      return { type: 'reply', reply: r(250, 'test.local Hello') }
    case 'MAIL':
      h.rcpts = []
      return { type: 'reply', reply: r(250, 'Sender OK', '2.1.0') }
    case 'RCPT':
      h.rcpts.push(c.to.raw)
      return { type: 'reply', reply: r(250, 'Recipient OK', '2.1.5') }
    case 'DATA':
      return { type: 'reply', reply: r(354, 'go ahead') }
    case 'BDAT':
      if (c.last) return null
      return { type: 'reply', reply: r(250, `${c.size} octets received`, '2.0.0') }
    case 'RSET':
    case 'NOOP':
      return { type: 'reply', reply: r(250, 'OK', '2.0.0') }
    case 'QUIT':
      return { type: 'reply', reply: r(221, 'bye', '2.0.0') }
    case 'VRFY':
      return { type: 'reply', reply: r(252, 'Cannot VRFY', '2.5.2') }
    case 'EXPN':
    case 'HELP':
      return { type: 'reply', reply: r(214, 'Help', '2.0.0') }
    case 'STARTTLS':
      return { type: 'reply', reply: r(220, 'Go ahead', '2.0.0'), after: 'starttls' }
    case 'AUTH':
      if (c.initialResponse !== null) return { type: 'reply', reply: r(235, 'Authenticated', '2.7.0') }
      return { type: 'reply', reply: r(334, '') }
    case 'UNKNOWN':
      return { type: 'reply', reply: r(500, 'Unrecognized command', '5.5.1') }
  }
}

export class Harness {
  readonly engine: SmtpServerEngine
  readonly events: SmtpServerEvent[] = []
  readonly actions: EngineAction<SmtpServerEvent>[] = []
  out = ''
  closed = false
  tls = false
  rcpts: string[] = []
  readonly lmtp: boolean
  responder: Responder | null

  constructor(opts: Partial<SmtpServerOptions> = {}, responder: Responder | null = acceptAll, banner = true) {
    const o = options(opts)
    this.lmtp = o.mode === 'lmtp'
    this.engine = createServerEngine(o)
    this.responder = responder
    if (banner) this.submit({ type: 'banner', reply: r(220, 'test.local ESMTP') })
    this.out = ''
  }

  #queue: EngineAction<SmtpServerEvent>[] = []
  #applying = false

  /** Like the wire driver: actions produced while answering an event queue up instead of recursing. */
  #apply(actions: readonly EngineAction<SmtpServerEvent>[]): void {
    this.#queue.push(...actions)
    if (this.#applying) return
    this.#applying = true
    for (let a = this.#queue.shift(); a; a = this.#queue.shift()) {
      this.actions.push(a)
      if (a.type === 'write') this.out += Buffer.from(a.bytes).toString('utf8')
      else if (a.type === 'close') this.closed = true
      else if (a.type === 'event') {
        this.events.push(a.event)
        const input = this.responder?.(a.event, this)
        if (input) this.#apply(this.engine.submit(input))
      }
    }
    this.#applying = false
  }

  push(...chunks: (string | Uint8Array)[]): this {
    for (const c of chunks) this.#apply(this.engine.push(typeof c === 'string' ? Buffer.from(c, 'latin1') : c))
    return this
  }

  submit(input: SmtpServerInput): this {
    this.#apply(this.engine.submit(input))
    return this
  }

  transport(event: Parameters<SmtpServerEngine['transport']>[0]): this {
    if (event.type === 'tls-established') this.tls = true
    this.#apply(this.engine.transport(event))
    return this
  }

  /** Reply codes written so far, one per reply (multi-line replies count once). */
  get codes(): number[] {
    return this.out
      .split('\r\n')
      .filter((l) => /^\d{3} /.test(l))
      .map((l) => Number(l.slice(0, 3)))
  }

  get commands(): string[] {
    return this.events.flatMap((e) => (e.type === 'command' ? [e.command.verb] : []))
  }

  get errors(): string[] {
    return this.events.flatMap((e) => (e.type === 'protocol-error' ? [e.error] : []))
  }

  /** Message bytes handed to the session, concatenated. */
  get body(): string {
    return Buffer.concat(this.events.flatMap((e) => (e.type === 'data' ? [e.bytes] : []))).toString('latin1')
  }

  get ended(): number {
    return this.events.filter((e) => e.type === 'data' && e.last).length
  }

  clear(): this {
    this.out = ''
    this.events.length = 0
    this.actions.length = 0
    return this
  }
}

export const ready = (opts: Partial<SmtpServerOptions> = {}) => new Harness(opts).push('EHLO client.test\r\n').clear()
export const inTxn = (opts: Partial<SmtpServerOptions> = {}) =>
  ready(opts).push('MAIL FROM:<a@b.test>\r\n', 'RCPT TO:<c@d.test>\r\n').clear()
export const inData = (opts: Partial<SmtpServerOptions> = {}) => inTxn(opts).push('DATA\r\n').clear()
