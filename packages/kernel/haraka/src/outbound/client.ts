import type { EnhancedStatus, EsmtpParams, Logger, Reply, TlsInfo } from '#core'
import {
  createClientEngine,
  type PeerCapabilities,
  type SmtpClientEngine,
  type SmtpClientEvent,
  type SmtpClientInput,
  type SmtpCommand,
} from '@haraka/smtp'
import type { DriverConnection, ProtocolHandler } from '#wire'
import { isUtf8 } from './address.ts'
import type { DialTarget, Dialer } from './dial.ts'

/**
 * `starttls` is the STARTTLS command and its reply; `tls` the handshake and the session until its first reply, as TLS
 * 1.3 servers reject a handshake (a missing client certificate) after the client finished it.
 */
export type FailureStage = 'connect' | 'greeting' | 'ehlo' | 'starttls' | 'tls' | 'auth' | 'transaction' | 'timeout'

/** A connection-level failure: the host could not take a transaction. `reply` is the peer's, or a local one. */
export class SmtpFailure extends Error {
  readonly reply: Reply
  readonly stage: FailureStage
  /** The reply came from the peer (a DSN names it as Remote-MTA). */
  readonly remote: boolean

  constructor(stage: FailureStage, reply: Reply, remote: boolean) {
    super(`${stage}: ${reply.code} ${reply.lines.join(' ')}`)
    this.name = 'SmtpFailure'
    this.stage = stage
    this.reply = reply
    this.remote = remote
  }
}

/** A reply made here, not by a peer; `local` keeps a DSN from naming a Remote-MTA for it. */
export interface LocalReply extends Reply {
  readonly local: true
}

export const localReply = (code: number, enhanced: EnhancedStatus, text: string): LocalReply => ({
  code,
  enhanced,
  lines: [text],
  local: true,
})

export const isLocal = (reply: Reply): boolean => (reply as Partial<LocalReply>).local === true

export interface ClientTimeouts {
  readonly greetingMs: number
  readonly commandMs: number
  /** RFC 5321 §4.5.3.2.6: the reply after the final dot may take 10 minutes. */
  readonly dataEndMs: number
}

export interface ClientOptions {
  readonly helo: string
  readonly mode: 'smtp' | 'lmtp'
  readonly timeouts: ClientTimeouts
}

export interface Envelope {
  readonly from: string
  readonly mailParams: EsmtpParams
  readonly rcpts: readonly { readonly address: string; readonly params: EsmtpParams }[]
}

export interface TransactionResult {
  readonly mail: Reply
  readonly rcpts: readonly Reply[]
  /** Null when MAIL failed or no recipient was accepted, so no message was sent. */
  readonly final: Reply | null
  /** LMTP: one reply per accepted recipient, in RCPT order. */
  readonly lmtp: readonly Reply[] | null
}

const ok = (r: Reply) => r.code >= 200 && r.code < 300
const CLOSED: SmtpClientEvent = { type: 'closed' }
const empty = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() })

/**
 * One outbound SMTP/LMTP connection driven through `@haraka/smtp`'s client engine. Each method waits for the replies
 * it caused, in order; the engine pipelines when the peer offers PIPELINING. A pooled connection runs many
 * transactions; `messages` counts them.
 */
export class SmtpClient {
  readonly target: DialTarget
  readonly #opts: ClientOptions
  #conn: DriverConnection<SmtpClientInput> | null = null
  #engine: SmtpClientEngine | null = null
  #events: SmtpClientEvent[] = []
  /** Every pending `#next`: smtp_proxy can quit while a reply wait is still open, so waits overlap. */
  #waiters: ((timedOut: boolean) => void)[] = []
  #timer: NodeJS.Timeout | null = null
  #timerMs = -1
  #closed = false
  #caps: PeerCapabilities = new Map()
  tls: TlsInfo | null = null
  authenticated = false
  messages = 0
  /** Set when a transaction streamed (part of) a message body: a retry elsewhere needs a fresh body. */
  bodyUsed = false
  greeting: Reply | null = null

  private constructor(target: DialTarget, opts: ClientOptions) {
    this.target = target
    this.#opts = opts
  }

  static async connect(
    target: DialTarget,
    opts: ClientOptions,
    dial: Dialer,
    log: Logger,
    signal?: AbortSignal,
  ): Promise<SmtpClient> {
    const client = new SmtpClient(target, opts)
    const handler: ProtocolHandler<SmtpClientInput, SmtpClientEvent> = {
      createEngine: () => {
        client.#engine = createClientEngine({ mode: opts.mode, helo: opts.helo, maxReplyLines: 100 })
        return client.#engine
      },
      onEvent: (event) => client.#push(event),
      onClose: () => client.#push(CLOSED),
    }
    try {
      client.#conn = await dial(target, handler, log, signal)
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      const text = `connect to ${target.servername}[${target.ip}]:${target.port} failed: ${e.code ?? e.message}`
      throw new SmtpFailure('connect', localReply(451, '4.4.1', text), false)
    }
    client.tls = client.#conn.info.tls
    const greeting = await client.#event('greeting', ['greeting'], opts.timeouts.greetingMs)
    client.greeting = greeting.reply
    if (greeting.reply.code !== 220) {
      client.close('greeting refused')
      throw new SmtpFailure('greeting', greeting.reply, true)
    }
    await client.hello()
    return client
  }

  get log(): Logger {
    return (this.#conn as DriverConnection<SmtpClientInput>).log
  }

  /** Rebinds the connection's lines to the message it now carries (a pooled connection serves many). */
  bind(log: Logger): void {
    const { queue_id, trace_id, txn_id, tenant } = log.context
    ;(this.#conn as DriverConnection<SmtpClientInput>).rebind({ queue_id, trace_id, txn_id, tenant })
  }

  get capabilities(): PeerCapabilities {
    return this.#caps
  }

  get closed(): boolean {
    return this.#closed
  }

  #clearTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
      this.#timerMs = -1
    }
  }

  #armTimer(ms: number): void {
    if (this.#timer !== null && this.#timerMs === ms) {
      this.#timer.refresh()
      return
    }
    this.#clearTimer()
    this.#timerMs = ms
    const t = setTimeout(() => {
      this.#timer = null
      this.#timerMs = -1
      this.#wake(true)
    }, ms)
    t.unref()
    this.#timer = t
  }

  #push(event: SmtpClientEvent): void {
    if (event.type === 'closed') {
      if (this.#closed) return
      this.#closed = true
      this.#clearTimer()
    }
    if (event.type === 'tls-established') this.tls = event.tls
    this.#events.push(event)
    this.#wake(false)
  }

  #wake(timedOut: boolean): void {
    const waiters = this.#waiters
    this.#waiters = []
    for (const wake of waiters) wake(timedOut)
  }

  async #next(ms: number, stage: FailureStage): Promise<SmtpClientEvent> {
    while (this.#events.length === 0) {
      if (this.#closed) return CLOSED
      this.#armTimer(ms)
      const timedOut = await new Promise<boolean>((resolve) => {
        this.#waiters.push(resolve)
      })
      if (timedOut) {
        this.close('timeout')
        throw new SmtpFailure(stage, localReply(451, '4.4.2', `timeout waiting for the ${stage} reply`), false)
      }
    }
    return this.#events.shift() as SmtpClientEvent
  }

  async #expect(stage: FailureStage, ms = this.#opts.timeouts.commandMs): Promise<SmtpClientEvent> {
    const event = await this.#next(ms, stage)
    if (event.type === 'closed') {
      const why = event.error ? `: ${event.error.message}` : ''
      throw new SmtpFailure(stage, localReply(451, '4.4.2', `connection lost during ${stage}${why}`), false)
    }
    if (event.type === 'protocol-error') {
      throw new SmtpFailure(stage, localReply(451, '4.5.0', `SMTP protocol error from peer: ${event.error}`), false)
    }
    return event
  }

  /** The next event, which must be one of `types`: the engine emits one reply per command, in order. */
  async #event<T extends SmtpClientEvent['type']>(
    stage: FailureStage,
    types: readonly T[],
    ms?: number,
  ): Promise<Extract<SmtpClientEvent, { type: T }>> {
    const event = await this.#expect(stage, ms)
    if (types.includes(event.type as T)) return event as Extract<SmtpClientEvent, { type: T }>
    // only an engine bug gives another event; the session cannot continue
    /* node:coverage ignore next 2 */
    this.close('unexpected event')
    throw new SmtpFailure(stage, localReply(451, '4.5.0', `unexpected ${event.type} during ${stage}`), false)
  }

  async #reply(stage: FailureStage, ms?: number): Promise<Reply> {
    return (await this.#event(stage, ['reply'], ms)).reply
  }

  #submit(input: SmtpClientInput): void {
    ;(this.#conn as DriverConnection<SmtpClientInput>).submit(input)
  }

  /** EHLO (LHLO for LMTP); falls back to HELO when EHLO is refused. `stage` names a failure before the first reply. */
  async hello(stage: FailureStage = 'ehlo'): Promise<void> {
    const verb = this.#opts.mode === 'lmtp' ? 'LHLO' : 'EHLO'
    this.#submit({ type: 'send', commands: [{ verb, host: this.#opts.helo }] })
    const event = await this.#event(stage, ['capabilities', 'reply'])
    if (event.type === 'capabilities') {
      this.#caps = event.capabilities
      return
    }
    if (verb === 'LHLO' || event.reply.code === 421) {
      this.close('hello refused')
      throw new SmtpFailure('ehlo', event.reply, true)
    }
    this.#submit({ type: 'send', commands: [{ verb: 'HELO', host: this.#opts.helo }] })
    const helo = await this.#reply('ehlo')
    if (!ok(helo)) {
      this.close('HELO refused')
      throw new SmtpFailure('ehlo', helo, true)
    }
    this.#caps = new Map()
  }

  /** STARTTLS, then EHLO again (RFC 3207 §4.2). Throws when the peer refuses or the handshake fails. */
  async starttls(): Promise<TlsInfo> {
    this.#submit({ type: 'send', commands: [{ verb: 'STARTTLS' }] })
    const reply = await this.#reply('starttls')
    if (reply.code !== 220) throw new SmtpFailure('starttls', reply, true)
    const event = await this.#event('tls', ['tls-established'])
    await this.hello('tls')
    return event.tls
  }

  /**
   * AUTH PLAIN, or LOGIN when only that is offered (RFC 4954). Credentials go only over TLS unless `cleartext` (the
   * caller's `tls=none`); without it a cleartext session fails with nothing sent.
   */
  async auth(user: string, pass: string, opts: { readonly cleartext?: boolean } = {}): Promise<void> {
    if (this.tls === null && opts.cleartext !== true) {
      throw new SmtpFailure('auth', localReply(451, '4.7.4', 'AUTH refused: the session is not encrypted'), false)
    }
    const offered = (this.#caps.get('AUTH') ?? []).map((m) => m.toUpperCase())
    const b64 = (s: string) => Buffer.from(s).toString('base64')
    const login = !offered.includes('PLAIN') && offered.includes('LOGIN')
    const steps = login ? [b64(user), b64(pass)] : []
    let aborted = false
    this.#submit({
      type: 'send',
      commands: [
        login
          ? { verb: 'AUTH', mechanism: 'LOGIN', initialResponse: null }
          : { verb: 'AUTH', mechanism: 'PLAIN', initialResponse: b64(`\0${user}\0${pass}`) },
      ],
    })
    for (;;) {
      const event = await this.#event('auth', ['auth-challenge', 'reply'])
      if (event.type === 'auth-challenge') {
        const next = steps.shift()
        if (next === undefined) {
          if (aborted) {
            this.close('unexpected AUTH challenge')
            throw new SmtpFailure('auth', localReply(451, '4.5.0', 'unexpected AUTH challenge from peer'), false)
          }
          aborted = true
          this.#submit({ type: 'auth-response', response: '*' })
          continue
        }
        this.#submit({ type: 'auth-response', response: next })
        continue
      }
      if (event.reply.code !== 235) throw new SmtpFailure('auth', event.reply, true)
      this.authenticated = true
      return
    }
  }

  /**
   * One transaction: MAIL, every RCPT and DATA go out as one pipelined group when PIPELINING is offered.
   * `everyRcpt` sends the message only if the peer accepts every recipient.
   */
  async transaction(
    env: Envelope,
    body: ReadableStream<Uint8Array>,
    { everyRcpt = false } = {},
  ): Promise<TransactionResult> {
    const path = (raw: string) => ({ raw, utf8: isUtf8(raw) })
    const envelope: SmtpCommand[] = [
      { verb: 'MAIL', from: path(env.from), params: env.mailParams },
      ...env.rcpts.map((r) => ({ verb: 'RCPT' as const, to: path(r.address), params: r.params })),
    ]
    // a lone recipient stays pipelined: when it is refused, nobody gets the message
    const holdData = everyRcpt && env.rcpts.length > 1
    this.bodyUsed = false
    this.messages++
    this.#submit({ type: 'send', commands: holdData ? envelope : [...envelope, { verb: 'DATA' }] })
    const mail = this.#closing(await this.#reply('transaction'))
    const rcpts: Reply[] = []
    for (const _ of env.rcpts) rcpts.push(this.#closing(await this.#reply('transaction')))
    const accepted = ok(mail) ? rcpts.filter(ok).length : 0
    if (holdData && accepted < rcpts.length) return { mail, rcpts, final: null, lmtp: null }
    const data = holdData ? await this.command({ verb: 'DATA' }) : await this.#reply('transaction')
    if (data.code !== 354) return { mail, rcpts, final: accepted ? data : null, lmtp: null }
    // RFC 2920 §3.1: a 354 after every RCPT failed still needs a message; send an empty one
    if (accepted) this.bodyUsed = true
    this.#submit({ type: 'data', source: accepted ? body : empty(), chunking: false })
    if (this.#opts.mode === 'lmtp' && accepted) {
      let replies: readonly Reply[]
      let failure: Reply | null = null
      try {
        const event = await this.#event('transaction', ['lmtp-replies'], this.#opts.timeouts.dataEndMs)
        replies = event.replies
      } catch (err) {
        const partial = this.#engine?.pendingLmtpReplies ?? []
        if (!(err instanceof SmtpFailure) || partial.length === 0) throw err
        replies = [...partial]
        failure = err.reply
      }
      if (replies.length < accepted) {
        // RFC 2033 §4.2 / v3 #3673: once any recipient has its final LMTP reply, settle the answered
        // recipients as replied and temp-fail only the rest so delivered recipients are never re-delivered.
        if (failure === null) {
          try {
            await this.#expect('transaction', this.#opts.timeouts.commandMs)
            failure = localReply(451, '4.4.2', 'LMTP connection ended before every recipient was answered')
          } catch (err) {
            failure = err instanceof SmtpFailure ? err.reply : localReply(451, '4.4.2', String(err))
          }
        }
        this.close('incomplete LMTP replies')
        const settled = [...replies]
        while (settled.length < accepted) settled.push(failure)
        return { mail, rcpts, final: settled.find(ok) ?? settled[0] ?? null, lmtp: settled }
      }
      return { mail, rcpts, final: replies.find(ok) ?? replies[0] ?? null, lmtp: replies }
    }
    const final = await this.#reply('transaction', this.#opts.timeouts.dataEndMs)
    return { mail, rcpts, final: accepted ? final : null, lmtp: null }
  }

  /**
   * RFC 5321 §3.8: a 421 means the server is closing the channel, so no reply follows; the transaction fails with the
   * 421 itself, which says why (a provider's rate limit), instead of with the lost connection that comes next.
   */
  #closing(reply: Reply): Reply {
    if (reply.code !== 421) return reply
    this.close('421 from peer')
    throw new SmtpFailure('transaction', reply, true)
  }

  /** One command and its reply: `smtp_proxy` steps a transaction as its own client's commands arrive. */
  async command(command: SmtpCommand): Promise<Reply> {
    this.#submit({ type: 'send', commands: [command] })
    return this.#reply('transaction')
  }

  /** The message after a 354 to DATA, and the reply to its end. */
  async data(body: ReadableStream<Uint8Array>): Promise<Reply> {
    this.bodyUsed = true
    this.#submit({ type: 'data', source: body, chunking: false })
    return this.#reply('transaction', this.#opts.timeouts.dataEndMs)
  }

  /** RSET before reuse; false when the connection is no longer usable. */
  async reset(): Promise<boolean> {
    if (this.#closed) return false
    try {
      this.#submit({ type: 'send', commands: [{ verb: 'RSET' }] })
      return ok(await this.#reply('transaction'))
    } catch {
      return false
    }
  }

  async quit(): Promise<void> {
    if (this.#closed) return
    this.#submit({ type: 'send', commands: [{ verb: 'QUIT' }] })
    try {
      await this.#next(this.#opts.timeouts.commandMs, 'transaction')
    } catch {
      // the peer did not answer QUIT; the connection is closed either way
    }
    this.close('quit')
  }

  close(reason: string): void {
    this.#closed = true
    this.#clearTimer()
    this.#conn?.close(reason)
    this.#wake(false)
  }
}
