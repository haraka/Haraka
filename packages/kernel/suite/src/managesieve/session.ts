import { type AccountId, type AuthIdentity, type Logger, publishDiagnostic, type TlsInfo } from 'haraka/core'
import type { AuthFailureReason, MechanismName, SaslContext, SaslExchange, SaslService } from '#auth'
import { compile } from '@haraka/sieve'
import type { ScriptRefusal } from '../sieve/snoozed.ts'
import { checkName, ScriptError, type ScriptStore } from '#sieve'
import type { DriverConnection, ProtocolHandler } from 'haraka/wire'
import type { Item, Response, ResponseCode } from './encode.ts'
import {
  type Arg,
  AUTH_IDLE_TIMER,
  type Command,
  type EngineOptions,
  ManageSieveEngine,
  type ManageSieveEvent,
  type ManageSieveInput,
} from './engine.ts'

export interface SessionOptions {
  readonly sasl: SaslService
  readonly scripts: ScriptStore
  /** This server's name, for the SASL context. */
  readonly me: string
  readonly implementation: string
  /** The listener is `tls=starttls`: offer STARTTLS until TLS is up. */
  readonly starttls: boolean
  /** The SIEVE capability, and what PUTSCRIPT and CHECKSCRIPT may `require`. */
  readonly extensions: readonly string[]
  /** Refuses a script that compiles but may not be stored (PUTSCRIPT and CHECKSCRIPT answer NO with the reason). */
  readonly refuse?: ScriptRefusal
  readonly maxRedirects: number
  /** Failed AUTHENTICATE commands before BYE. */
  readonly maxAuthFailures: number
  /** Unknown or malformed commands before BYE. */
  readonly maxBadCommands: number
  readonly engine?: Partial<EngineOptions>
}

type Conn = DriverConnection<ManageSieveInput>

const utf8 = new TextDecoder('utf-8', { fatal: true })
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const ok = (text?: string, code?: ResponseCode, lines?: readonly (readonly Item[])[]): Response => ({
  status: 'OK',
  ...(code && { code }),
  ...(text !== undefined && { text }),
  ...(lines && { lines }),
})
const no = (text: string, code?: ResponseCode): Response => ({ status: 'NO', ...(code && { code }), text })
const bye = (text: string, code?: ResponseCode): Response => ({ status: 'BYE', ...(code && { code }), text })

/** String arguments may also arrive as atoms (`AUTHENTICATE PLAIN`); both are accepted. */
const bytesOf = (a: Arg): Uint8Array | null =>
  a.type === 'string' ? a.value : a.type === 'atom' ? Buffer.from(a.value, 'latin1') : null

class BadArgs extends Error {}

interface Exchange {
  readonly exchange: SaslExchange
  readonly mechanism: MechanismName
}

/** `s` string, `n` number, `?` makes the rest optional. */
function argsOf(pattern: string, args: readonly Arg[]): (Uint8Array | number | undefined)[] {
  const out: (Uint8Array | number | undefined)[] = []
  let optional = false
  let i = 0
  for (const p of pattern) {
    if (p === '?') {
      optional = true
      continue
    }
    const a = args[i++]
    if (a === undefined) {
      if (!optional) throw new BadArgs('missing argument')
      out.push(undefined)
      continue
    }
    const v = p === 'n' ? (a.type === 'number' ? a.value : null) : bytesOf(a)
    if (v === null) throw new BadArgs(p === 'n' ? 'expected a number' : 'expected a string')
    out.push(v)
  }
  if (i < args.length) throw new BadArgs('too many arguments')
  return out
}

const text = (b: Uint8Array): string => {
  try {
    return utf8.decode(b)
  } catch {
    throw new BadArgs('not valid UTF-8')
  }
}

type State = 'any' | 'auth' | 'nonauth'

const COMMANDS: Readonly<Record<string, { readonly state: State; readonly args: string }>> = {
  CAPABILITY: { state: 'any', args: '' },
  LOGOUT: { state: 'any', args: '' },
  NOOP: { state: 'any', args: '?s' },
  AUTHENTICATE: { state: 'nonauth', args: 's?s' },
  STARTTLS: { state: 'nonauth', args: '' },
  HAVESPACE: { state: 'auth', args: 'sn' },
  PUTSCRIPT: { state: 'auth', args: 'ss' },
  LISTSCRIPTS: { state: 'auth', args: '' },
  SETACTIVE: { state: 'auth', args: 's' },
  GETSCRIPT: { state: 'auth', args: 's' },
  DELETESCRIPT: { state: 'auth', args: 's' },
  RENAMESCRIPT: { state: 'auth', args: 'ss' },
  CHECKSCRIPT: { state: 'auth', args: 's' },
  UNAUTHENTICATE: { state: 'auth', args: '' },
}

/** One ManageSieve connection: engine events in, store and SASL calls, responses out. */
export class ManageSieveSession {
  readonly #opts: SessionOptions
  readonly #conn: Conn
  #tls: TlsInfo | null
  #identity: AuthIdentity | null = null
  #exchange: Exchange | null = null
  #failures = 0
  #bad = 0
  #commands = 0
  #busy = false
  #draining = false
  #closed = false
  readonly #started = Date.now()

  constructor(opts: SessionOptions, conn: Conn) {
    this.#opts = opts
    this.#conn = conn
    this.#tls = conn.info.tls
  }

  get #log(): Logger {
    return this.#conn.log.child({ origin: 'managesieve' })
  }

  get #account(): AccountId {
    return (this.#identity as AuthIdentity).account as AccountId
  }

  get #sasl(): SaslContext {
    return {
      protocol: 'managesieve',
      remoteIp: this.#conn.info.remote.ip,
      tls: this.#tls,
      service: 'sieve',
      host: this.#opts.me,
      sessionId: this.#conn.id,
    }
  }

  #respond(response: Response): void {
    this.#conn.submit({ type: 'response', response })
  }

  open(): void {
    publishDiagnostic('haraka:session:start', { session: this.#conn.id, protocol: 'managesieve' })
    this.#respond(ok(undefined, undefined, this.#capabilities()))
  }

  /** Shutdown: BYE now when idle, else after the command in progress. */
  drain(): void {
    this.#draining = true
    if (!this.#busy) this.#respond(bye('Server shutting down', { name: 'TRYLATER' }))
  }

  #capabilities(): Item[][] {
    const o = this.#opts
    const lines: Item[][] = [
      ['IMPLEMENTATION', o.implementation],
      ['SASL', o.sasl.mechanisms(this.#sasl).join(' ')],
      ['SIEVE', o.extensions.join(' ')],
    ]
    if (o.starttls && !this.#tls && !this.#identity) lines.push(['STARTTLS'])
    lines.push(['MAXREDIRECTS', String(o.maxRedirects)])
    if (o.extensions.includes('enotify')) lines.push(['NOTIFY', 'mailto'])
    if (this.#identity) lines.push(['OWNER', this.#identity.authzid ?? this.#identity.username])
    lines.push(['VERSION', '1.0'], ['UNAUTHENTICATE'])
    return lines
  }

  async onEvent(ev: ManageSieveEvent): Promise<void> {
    switch (ev.type) {
      case 'command': {
        this.#busy = true
        this.#commands++
        const started = performance.now()
        const response = await this.#command(ev.command)
        publishDiagnostic('haraka:command', {
          protocol: 'managesieve',
          // an unknown name is the client's own text, which the command metric must not take as a label
          command: Object.hasOwn(COMMANDS, ev.command.name) ? ev.command.name : 'other',
          status: response.status.toLowerCase(),
          durationMs: performance.now() - started,
          session: this.#conn.id,
          txn: null,
        })
        return this.#finish(response)
      }
      case 'auth-response':
        return this.#finish(await this.#authResponse(ev.args))
      case 'protocol-error':
        this.#log.info(`protocol error ${ev.error}: ${ev.message}`)
        if (ev.error === 'line-too-long') return this.#respond(bye('Line too long'))
        if (this.#exchange) return this.#finish(this.#failure('malformed'))
        if (ev.error === 'literal-too-large') return this.#respond(no(ev.message, { name: 'QUOTA/MAXSIZE' }))
        return this.#respond(this.#badCommand(`Syntax: ${ev.message}`))
      case 'tls':
        this.#tls = ev.tls
        return this.#respond(ok('TLS negotiation successful', undefined, this.#capabilities()))
      case 'timeout':
        if (ev.name === AUTH_IDLE_TIMER || !this.#identity) return this.#respond(bye('Idle timeout'))
        return
      case 'closed':
        return this.#close(ev.error)
    }
  }

  /** The final response of a command; PENDING while AUTHENTICATE waits for the client. */
  #finish(response: Response): void {
    if (response === PENDING) return
    this.#respond(response)
    this.#busy = false
    if (this.#draining) this.#respond(bye('Server shutting down', { name: 'TRYLATER' }))
  }

  #close(error?: Error): void {
    if (this.#closed) return
    this.#closed = true
    publishDiagnostic('haraka:session:end', {
      session: this.#conn.id,
      protocol: 'managesieve',
      durationMs: Date.now() - this.#started,
    })
    this.#exchange?.exchange.abort()
    this.#exchange = null
    const who = this.#identity ? JSON.stringify(this.#identity.username) : '-'
    this.#log.info(
      `disconnect user=${who} commands=${this.#commands} time=${((Date.now() - this.#started) / 1000).toFixed(3)}${error ? ` error=${JSON.stringify(error.message)}` : ''}`,
    )
  }

  async #command(c: Command): Promise<Response> {
    const spec = Object.hasOwn(COMMANDS, c.name) ? COMMANDS[c.name] : undefined
    if (!spec) return this.#badCommand('Unknown command')
    if (spec.state === 'auth' && !this.#identity) return no('Authenticate first')
    if (spec.state === 'nonauth' && this.#identity) return no('Already authenticated')
    try {
      const args = argsOf(spec.args, c.args)
      return await this.#run(c.name, args)
    } catch (err) {
      if (err instanceof BadArgs) return this.#badCommand(`${c.name}: ${err.message}`)
      if (err instanceof ScriptError) return no(err.message, { name: err.code })
      this.#log.error(`${c.name} failed`, err instanceof Error ? err : new Error(String(err)))
      return no('Temporary failure, try again later', { name: 'TRYLATER' })
    }
  }

  #badCommand(text: string): Response {
    this.#bad++
    if (this.#bad < this.#opts.maxBadCommands) return no(text)
    this.#log.notice(`closing after ${this.#bad} bad commands`)
    return bye('Too many bad commands')
  }

  async #run(name: string, args: (Uint8Array | number | undefined)[]): Promise<Response> {
    const s = (i: number) => text(args[i] as Uint8Array)
    const { scripts } = this.#opts
    const signal = this.#conn.signal
    switch (name) {
      case 'CAPABILITY':
        return ok(undefined, undefined, this.#capabilities())
      case 'LOGOUT':
        return ok('Logout completed')
      case 'NOOP':
        return args[0] === undefined ? ok('NOOP completed') : ok('Done', { name: 'TAG', arg: s(0) })
      case 'STARTTLS':
        if (!this.#opts.starttls || this.#tls) return no('STARTTLS is not available')
        return ok('Begin TLS negotiation')
      case 'AUTHENTICATE':
        return this.#authenticate(s(0).toUpperCase(), args[1] as Uint8Array | undefined)
      case 'UNAUTHENTICATE':
        this.#log.info(`unauthenticate user=${JSON.stringify(this.#identity?.username)}`)
        this.#identity = null
        return ok()
      case 'HAVESPACE': {
        const script = s(0)
        checkName(script, scripts.limits)
        await scripts.checkSpace(this.#account, script, args[1] as number, signal)
        return ok()
      }
      case 'PUTSCRIPT': {
        const script = s(0)
        const bytes = args[1] as Uint8Array
        checkName(script, scripts.limits)
        if (!bytes.length) return no('Empty script')
        if (bytes.length > scripts.limits.maxScriptBytes)
          return no(`Script is larger than ${scripts.limits.maxScriptBytes} octets`, { name: 'QUOTA/MAXSIZE' })
        const source = s(1)
        const compiled = compile(source, { extensions: this.#opts.extensions })
        if (!compiled.ok) return no(compiled.error.message)
        const refused = await this.#opts.refuse?.(this.#account, compiled.script, signal)
        if (refused) return no(refused)
        await scripts.put(this.#account, script, source, signal)
        this.#log.info(`putscript name=${JSON.stringify(script)} bytes=${bytes.length}`)
        return ok()
      }
      case 'CHECKSCRIPT': {
        const compiled = compile(s(0), { extensions: this.#opts.extensions })
        if (!compiled.ok) return no(compiled.error.message)
        const refused = await this.#opts.refuse?.(this.#account, compiled.script, signal)
        return refused ? no(refused) : ok()
      }
      case 'LISTSCRIPTS': {
        const list = await scripts.list(this.#account, signal)
        return ok(
          undefined,
          undefined,
          list.map((x) => (x.active ? [x.name, { atom: 'ACTIVE' }] : [x.name])),
        )
      }
      case 'GETSCRIPT': {
        const found = await this.#find(s(0))
        return ok(undefined, undefined, [[found.source]])
      }
      case 'SETACTIVE': {
        const script = s(0)
        await scripts.activate(this.#account, script === '' ? null : (await this.#find(script)).id, signal)
        this.#log.info(`setactive name=${JSON.stringify(script)}`)
        return ok()
      }
      case 'DELETESCRIPT': {
        const script = s(0)
        await scripts.delete(this.#account, (await this.#find(script)).id, signal)
        this.#log.info(`deletescript name=${JSON.stringify(script)}`)
        return ok()
      }
      default: {
        const [from, to] = [s(0), s(1)]
        await scripts.rename(this.#account, from, to, signal)
        this.#log.info(`renamescript from=${JSON.stringify(from)} to=${JSON.stringify(to)}`)
        return ok()
      }
    }
  }

  async #find(name: string) {
    const found = await this.#opts.scripts.get(this.#account, name, this.#conn.signal)
    if (!found) throw new ScriptError('NONEXISTENT', 'There is no script by that name')
    return found
  }

  // --- SASL (RFC 5804 §2.1)

  async #authenticate(mechanism: string, initial: Uint8Array | undefined): Promise<Response> {
    const { sasl } = this.#opts
    const ctx = this.#sasl
    const exchange = sasl.mechanisms(ctx).includes(mechanism) ? sasl.start(mechanism, ctx) : null
    if (!exchange) return no(`Mechanism ${mechanism} is not available`)
    this.#exchange = { exchange, mechanism }
    if (initial === undefined) return this.#step(null)
    const decoded = this.#decode(initial)
    return decoded ? this.#step(decoded) : this.#failure('malformed')
  }

  #decode(b: Uint8Array): Uint8Array | null {
    const s = Buffer.from(b).toString('latin1')
    return BASE64.test(s) ? Buffer.from(s, 'base64') : null
  }

  /** The challenge is sent here; the final response goes back to `#command`'s caller. */
  async #step(response: Uint8Array | null): Promise<Response> {
    const { exchange, mechanism } = this.#exchange as Exchange
    let step: Awaited<ReturnType<SaslExchange['step']>>
    try {
      step = await exchange.step(response, this.#conn.signal)
    } catch (err) {
      this.#exchange = null
      this.#log.error(`AUTHENTICATE ${mechanism} failed`, err instanceof Error ? err : new Error(String(err)))
      return no('Temporary failure, try again later', { name: 'TRYLATER' })
    }
    if (step.type === 'challenge') return this.#challenge(step.data)
    if (step.type === 'failure') return this.#failure(step.reason)
    if (step.identity.account === null) {
      this.#log.info(`auth refused user=${JSON.stringify(step.identity.username)} mech=${mechanism}: no account`)
      return this.#failure('unknown-user')
    }
    this.#exchange = null
    this.#identity = step.identity
    this.#log.info(`auth ok user=${JSON.stringify(step.identity.username)} mech=${mechanism}`)
    const data = step.data?.length ? { name: 'SASL', arg: Buffer.from(step.data).toString('base64') } : undefined
    return ok('Authenticated', data)
  }

  /** Sentinel: the command is still in progress, waiting for the client's `auth-response`. */
  #challenge(data: Uint8Array): Response {
    this.#conn.submit({ type: 'challenge', data })
    return PENDING
  }

  #failure(reason: AuthFailureReason): Response {
    const mechanism = this.#exchange?.mechanism ?? ''
    this.#exchange?.exchange.abort()
    this.#exchange = null
    if (reason !== 'temporary') this.#failures++
    this.#log.info(`auth failed mech=${mechanism} reason=${reason} failures=${this.#failures}`)
    if (reason === 'too-many-attempts' || this.#failures >= this.#opts.maxAuthFailures)
      return bye('Too many authentication failures')
    if (reason === 'temporary') return no('Temporary failure, try again later', { name: 'TRYLATER' })
    return no('Authentication failed')
  }

  async #authResponse(args: readonly Arg[]): Promise<Response> {
    const exchange = this.#exchange as Exchange
    const value = args.length === 0 ? new Uint8Array(0) : args.length === 1 ? bytesOf(args[0] as Arg) : null
    if (value?.length === 1 && value[0] === 0x2a) {
      exchange.exchange.abort()
      this.#exchange = null
      return no('Authentication aborted')
    }
    const decoded = value && this.#decode(value)
    return decoded ? this.#step(decoded) : this.#failure('malformed')
  }
}

const PENDING: Response = { status: 'OK' }

export interface ManageSieveHandler extends ProtocolHandler<ManageSieveInput, ManageSieveEvent> {
  readonly sessions: ReadonlySet<ManageSieveSession>
}

/** The ManageSieve protocol handler for one listener. */
export function createManageSieveHandler(opts: SessionOptions): ManageSieveHandler {
  const of = new WeakMap<Conn, ManageSieveSession>()
  const sessions = new Set<ManageSieveSession>()
  return {
    sessions,
    // RFC 5804 §1.3: TRYLATER
    refuse: () => Buffer.from('BYE (TRYLATER) "Too many connections"\r\n'),
    createEngine: () => new ManageSieveEngine(opts.engine),
    onOpen(conn) {
      const session = new ManageSieveSession(opts, conn)
      of.set(conn, session)
      sessions.add(session)
      session.open()
    },
    onEvent: (event, conn) => (of.get(conn) as ManageSieveSession).onEvent(event),
    onClose(conn) {
      sessions.delete(of.get(conn) as ManageSieveSession)
    },
  }
}
