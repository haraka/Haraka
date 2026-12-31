// biome-ignore-all lint/suspicious/noExplicitAny: the compat Connection is v3-shaped and untyped
import { isAscii } from 'node:buffer'
import diagnostics_channel from 'node:diagnostics_channel'
import net, { type BlockList } from 'node:net'
import type {
  Address,
  AuthIdentity,
  DecidedBy,
  Decision,
  DomainName,
  Logger,
  ListenerInfo,
  MaybePromise,
  Recipient,
  Tempfail,
  TransactionId,
  Reply,
  ResolvedScope,
  Services,
  SuppressionEntry,
  TlsInfo,
} from '#core'
import { HarakaError, type Kernel, reject, suppressionListRef, tempfail } from '#core'
import { inAddressList } from '#core/public-net'
import { SpoolPause } from '#core/spool'
import { authPolicyRef, type SaslExchange, type SaslService } from '#sasl'
import { banServiceRef } from '#ban'
import {
  advertise,
  type ExtensionRegistry,
  isHostOrAddress,
  parseXclient,
  type RespondHook,
  type SmtpCommand,
  type SmtpServerEvent,
  type SmtpServerInput,
} from '@haraka/smtp'
import type { DriverConnection } from '#wire'
import { displayAddress, parseDomain } from '#idna'
import { pathAddress } from '../address.ts'
import { type QueueReceipt, queueReply } from './hooks.ts'
import { directDeliverRef, type PendingMessage, recipientCheckRef } from '#queue'
import { dsnReporterRef } from '#outbound'
import { srsLookup } from '#queue'
import { date_to_str } from '@haraka/utils'
import * as constants from '@haraka/constants'
import type { HarakaHooks } from '../hooks.ts'
import { type LegacyAuthPlugin, legacyAuthSasl } from '../legacy/auth.ts'
import type { CompatHost } from '../legacy/compat.ts'
import { bindLegacy } from '../legacy/plugins.ts'
import { Expansion, sameMailbox, type Target, withSkipped } from './expansion.ts'
import { jsonNotes, tryDirectLocal } from '../queue-default.ts'
import { authservId, forgedOwnArNote, ORIGINAL_AR, sessionAuthResults } from '../mailauth/authserv.ts'
import { recordSenderAuth, refusalDecision } from './backscatter.ts'
import { legacyVerdictOf, mapReply } from './replies.ts'
import type { BodyBudget, MessageBody, SpoolSettings } from './body.ts'
import type { FilterOutcome } from './body-filter.ts'
import { credentialProbe } from './credentials.ts'
import { checkHeaders, checkMailFrom, type Submitter, submitter } from './sender-check.ts'
import { FilterRefused, runBodyFilters } from './submission-filter.ts'
import { type RecipientMeta, remoteState, SmtpSession, type SmtpTransaction, tlsView } from './state.ts'

const states = constants.connection.state as Record<string, number>

/** `plugin.name` in the results of a login that no v3 auth plugin checked. */
const NATIVE_AUTH = 'auth/sasl'

/** The failures v3's auth_base counted: it reached a verdict on the credentials, and the verdict was no. */
const WRONG_LOGIN: ReadonlySet<string> = new Set(['bad-credentials', 'unknown-user', 'disabled'])

/** Engine events plus the TLS upgrade, which the driver reports only to the engine (see `withTlsEvents`). */
export type SessionEvent = SmtpServerEvent | { readonly type: 'tls'; readonly tls: TlsInfo }

export interface SmtpSettings {
  readonly me: string
  /**
   * `required`: submission (RFC 6409 §4.3) — MAIL needs AUTH first. `none`: no AUTH on this listener, in EHLO or to
   * an AUTH command.
   */
  readonly auth: 'none' | 'optional' | 'required'
  /** Peers allowed to send XCLIENT (Postfix XCLIENT_README). */
  readonly xclient: BlockList | null
  readonly maxMessageBytes: number
  readonly maxReceived: number
  readonly addReceived: boolean
  readonly cleanAuthResults: boolean
  /** This server's authserv-id (RFC 8601), lower case, read per message as auth_results.ini may change. */
  readonly authservId: () => string
  /** After `<host> `; a line break starts another line (v3 `message.greeting[]`). */
  readonly banner: string
  /** v3 `uuid.banner_chars`: that much of the session id, in parentheses, after the first banner line. */
  readonly bannerUuidChars: number
  /** v3 `message.helo` and `message.close`: the EHLO/HELO and QUIT texts. */
  readonly heloText: string
  readonly closeText: string
  /** connection.ini `max.rcpt_targets`: the most targets one recipient may expand to, nested aliases counted. */
  readonly rcptTargets: number
  /** Authenticated sessions send only as their own addresses and those they hold a send right for. */
  readonly senderCheck: boolean
  /** smtp.ini `postmaster` (`postmasterAddress`); null: postmaster@ the first local domain, else @`me`. */
  readonly postmaster: string | null
  /** smtp.ini `postel` (v3 `connection.ini [main] postel`): envelope addresses are parsed in postel mode. */
  readonly postel: boolean
}

/** Where accepted mail goes when no `queue` plugin took it, and which recipients are ours. */
export interface DeliveryRules {
  /** `local`: mailboxes here, `relay`: accepted and forwarded; null: not ours. */
  domain(domain: string, signal: AbortSignal): Promise<'local' | 'relay' | null>
  /** True when a local address resolves to a mailbox, alias, list or catch-all. */
  exists(address: string, signal: AbortSignal): Promise<boolean>
  /** The domain table's `first`: the local domain set up first. */
  firstDomain(signal: AbortSignal): Promise<string | null>
  /** Something consumes local mail (`deliver`, or the caller's own queue); else inbound mail no queue hook takes gets v3's 451. */
  readonly localDelivery: boolean
  /** The core default queue (null: no queue store, v3's 451 "Queuing declined"). */
  enqueue:
    | ((
        session: SmtpSession,
        txn: SmtpTransaction,
        signal: AbortSignal,
        onlyRcpts?: readonly Recipient[],
      ) => Promise<QueueReceipt>)
    | null
}

export interface ExplainRecord {
  readonly decisions: SmtpTransaction['decisions']
  readonly changes: SmtpTransaction['changes']['entries']
}

/** What every session of one listener shares. */
export interface SmtpRuntime {
  readonly listener: ListenerInfo
  /** The listener's scope (00 §4.3), resolved once: every session starts in it. */
  readonly scope: ResolvedScope
  readonly kernel: Kernel<HarakaHooks>
  readonly services: Services
  readonly settings: SmtpSettings
  readonly extensions: ExtensionRegistry
  readonly rules: DeliveryRules
  readonly sasl: SaslService | null
  /** A v3 auth plugin (it inherits auth/auth_base): it answers AUTH when no SASL service is configured. */
  readonly legacyAuth: LegacyAuthPlugin | null
  /** The v3 `server` object legacy plugins get (`server.notes`). */
  readonly legacyServer: Record<string, any>
  readonly sessionOf: WeakMap<object, SmtpSession>
  readonly explained: (id: string, record: ExplainRecord) => void
  /** deliver.ini `[srs]`: bounces to rewritten senders in this domain are sent back to the original sender. */
  readonly srs: { readonly secret: string; readonly domain: string } | null
  /** smtp.ini `max_message_memory`, shared by every SMTP listener of the process. */
  readonly bodies: BodyBudget
  /** connection.ini `spool_after`, `spool_dir`. */
  readonly spool: SpoolSettings
}

const channels = {
  sessionStart: diagnostics_channel.channel('haraka:session:start'),
  sessionEnd: diagnostics_channel.channel('haraka:session:end'),
  txnStart: diagnostics_channel.channel('haraka:transaction:start'),
  txnEnd: diagnostics_channel.channel('haraka:transaction:end'),
  decision: diagnostics_channel.channel('haraka:decision'),
  /** `{ session, txn, bytes, outcome }`: a message's size once its data is in. */
  message: diagnostics_channel.channel('haraka:message'),
}

const r = (code: number, enhanced: Reply['enhanced'] | undefined, ...lines: string[]): Reply =>
  enhanced === undefined ? { code, lines } : { code, enhanced, lines }

/** An envelope address as the client sent it; `postel` is smtp.ini `[main] postel` (`AddressOptions`). */
const toAddress = (raw: string, postel = false): Address => pathAddress(raw, postel)

/**
 * RFC 5321 §4.2 reply text for a path that did not parse: names the domain's problem (an undecodable `xn--` label, a
 * bad character) when that is the cause, else the parser's own message.
 */
function pathError(raw: string, err: Error): string {
  const domain = raw.slice(raw.lastIndexOf('@') + 1)
  const parsed = raw.includes('@') && !domain.startsWith('[') ? parseDomain(domain) : null
  return parsed && !parsed.ok ? `domain ${domain}: ${parsed.reason}` : err.message
}

/** smtp.ini `postmaster`, with or without angle brackets as v3 took it. */
export function postmasterAddress(configured: string): string {
  const address = configured.replace(/^<(.*)>$/, '$1')
  let host: unknown
  try {
    host = toAddress(address).host
  } catch {}
  if (!host)
    throw new HarakaError('CONFIG_INVALID', `smtp.ini [main] postmaster: not an address with a domain: ${address}`)
  return address
}

const EIGHT_BIT = new Set(['8BITMIME', 'BINARYMIME'])

type TransactionOutcome = 'queued' | 'rejected' | 'tempfailed' | 'reset' | 'aborted'

const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64')

// RFC 5321 §4.1.3: an IPv6 address literal is tagged
const addressLiteral = (ip: string): string => `[${net.isIPv6(ip) ? 'IPv6:' : ''}${ip}]`

let cachedDateSec = -1
let cachedDateStr = ''
function rfc5322Now(): string {
  const now = Date.now()
  const sec = Math.floor(now / 1000)
  if (sec !== cachedDateSec) {
    cachedDateSec = sec
    cachedDateStr = date_to_str(new Date(sec * 1000))
  }
  return cachedDateStr
}

/**
 * One SMTP session: engine events in, kernel phases, replies out (00 §3.2; v3 connection.js as the behaviour
 * reference). Legacy plugins see the compat Connection, a view over this session's state.
 */
export class SessionDriver implements CompatHost {
  readonly #rt: SmtpRuntime
  readonly #conn: DriverConnection<SmtpServerInput>
  readonly session: SmtpSession
  /** v3 LOOP: after a connect-time refusal every command but QUIT gets the same reply. */
  #loop: Reply | null = null
  #sasl: SaslExchange | null = null
  #legacySasl: SaslService | null = null
  /** Success with server-final data (SCRAM `v=`) sent as a 334, waiting for the client's empty line. */
  #saslDone: AuthIdentity | null = null
  #authMechanism = ''
  /** The client's SASL responses for the exchange in progress; read once at success, then dropped. */
  #authResponses: Uint8Array[] = []
  #closed = false
  /** A `reset_transaction` chain is running: the disconnect cancels it instead of starting another. */
  #resetting = false
  /** The command waiting for its reply; a v3 plugin answering through `connection.respond` fills it. */
  #pending = false
  #legacyReplied = false
  /** The authenticated principal's send rules, read once per AUTH. */
  #submitter: Promise<Submitter> | null = null
  /** The budget refused a chunk: the transaction ends with 452. */
  #noRoom = false
  /** Stops reading the socket while the transaction's spool is behind. */
  readonly #spoolPause: SpoolPause

  constructor(rt: SmtpRuntime, conn: DriverConnection<SmtpServerInput>) {
    this.#rt = rt
    this.#conn = conn
    this.#spoolPause = new SpoolPause(conn)
    const info = conn.info
    this.session = new SmtpSession(conn.id, {
      protocol: 'smtp',
      listener: rt.listener,
      remote: info.remote,
      local: { ip: info.local.ip, port: info.local.port, host: rt.settings.me },
      proxy: info.proxy,
      tls: info.tls,
      scope: rt.scope,
      host: this,
      server: rt.legacyServer,
    })
    bindLegacy(this.session, { connection: this.session.connection as never })
  }

  /** The connection's logger with origin `smtp`, built on first use and again after a transaction rebind. */
  #logger: Logger | undefined

  /** Bound to the trace id too, so a session line joins its OTel trace (text sinks print it while tracing is on). */
  get #log(): Logger {
    this.#logger ??= this.#conn.log.child({ origin: 'smtp', trace_id: this.session.traceId })
    return this.#logger
  }

  #rebind(txn: TransactionId | undefined): void {
    this.#conn.rebind({ txn_id: txn })
    this.#logger = undefined
  }

  // --- output

  #submit(reply: Reply, after?: 'starttls' | 'close' | 'command' | 'data' | 'auth-continue'): void {
    if (this.#closed) return
    this.#pending = false
    // v3 plugins read last_response after refusals; keeping every 250 would cost each idle session its EHLO text
    if (reply.code >= 400) this.session.state.lastResponse = `${reply.code} ${reply.lines.join(' ')}`
    this.#conn.submit(after === undefined ? { type: 'reply', reply } : { type: 'reply', reply, after })
  }

  /** The compat Connection's `disconnect()`. */
  disconnect(): void {
    this.#close('plugin disconnect')
  }

  /** v3 plugins that answer a command themselves (`unrecognized_command` + `connection.respond`). */
  respond(reply: Reply): void {
    if (!this.#pending || this.#closed) return
    this.#legacyReplied = true
    this.#submit(reply)
  }

  #close(reason: string): void {
    if (this.#closed) return
    this.session.state.phase = states.DISCONNECTING
    this.#conn.close(reason)
  }

  #record(hook: string, decision: Decision | undefined, decidedBy: DecidedBy | null, reply: Reply | null): void {
    if (decision === undefined || decidedBy === null) return
    const rec = reply === null ? { decision, decidedBy } : { decision, decidedBy, reply }
    ;(this.session.transaction?.decisions ?? this.session.decisions).push(rec)
    const ids = { session: this.session.id, txn: this.session.transaction?.id ?? null }
    channels.decision.publish(reply === null ? { decidedBy, ...ids } : { decidedBy, reply, ...ids })
    if (decision.action === 'reject' || decision.action === 'tempfail') {
      this.#log.info(`${hook} ${decision.action} by ${decidedBy.plugin}: ${reply?.code ?? ''}`)
    }
  }

  #vars(rcpt?: Address): Record<string, string> {
    const from = this.session.transaction?.mailFrom
    return { sender: from ? from.format() : '<>', ...(rcpt ? { rcpt: rcpt.format() } : {}) }
  }

  // --- lifecycle

  /** connect_init → lookup_rdns → connect → banner (connection.js start). */
  async open(): Promise<void> {
    const { kernel } = this.#rt
    const s = this.session
    channels.sessionStart.publish({ session: s.id, traceId: s.traceId, protocol: s.protocol })
    if (this.#conn.log.isLevelEnabled('notice'))
      this.#log.notice(
        `connect ip=${s.remote.ip} port=${s.remote.port} local_ip=${s.local.ip} local_port=${s.local.port}`,
      )
    const ban = await this.#rt.services.find(banServiceRef)?.isBanned(s.remote.ip, this.#conn.signal)
    if (ban?.banned) {
      this.#log.notice(`refused banned ${s.remote.ip}${ban.reason ? `: ${ban.reason}` : ''}`)
      return this.#bannerReply(r(421, '4.7.0', `${s.local.host} Too many failures; try again later`), true)
    }
    const init = await kernel.lifecycle('connect_init', s)
    if (init.decision) return this.#banner(init.decision, true)
    const greet = await this.#greet(true)
    if (greet.reply.code === 220) return this.#conn.submit({ type: 'banner', reply: greet.reply })
    return this.#bannerReply(greet.reply, greet.close)
  }

  /** lookup_rdns (with `rdns`) → connect: the greeting, or the refusal and whether it closes. */
  async #greet(rdns: boolean): Promise<{ reply: Reply; close: boolean }> {
    const { kernel } = this.#rt
    const s = this.session
    if (rdns) {
      const out = await kernel.provide('lookup_rdns', s)
      if (out.decision) {
        const m = mapReply('lookup_rdns', out.decision)
        this.#record('lookup_rdns', out.decision, out.decidedBy, m.reply)
        return { reply: m.reply as Reply, close: m.close }
      }
      s.remote.host = this.#rdnsHost(typeof out.value === 'string' ? out.value : await this.#reverse())
      s.remote.info ??= s.remote.host
    }
    const out = await kernel.decide('connect', s)
    const m = mapReply('connect', out.decision)
    this.#record('connect', out.decision, out.decidedBy, m.reply)
    const reply = m.reply as Reply
    if (reply.code !== 220) return { reply, close: m.close }
    const lines = reply.lines.length && reply.lines[0] !== '' ? reply.lines : this.#greeting()
    return { reply: { code: 220, lines }, close: false }
  }

  #greeting(): string[] {
    const s = this.session
    const { banner, bannerUuidChars } = this.#rt.settings
    const [first, ...rest] = banner.split('\n')
    const id = bannerUuidChars > 0 ? ` (${s.id.slice(0, bannerUuidChars)})` : ''
    return [`${s.local.host} ${first}${id}`, ...rest]
  }

  #banner(decision: Decision, close: boolean): void {
    const d = decision as Tempfail
    this.#bannerReply(r(d.code, d.enhanced, ...(typeof d.text === 'string' ? [d.text] : d.text)), close)
  }

  /** A refusing greeting: 421 closes (RFC 5321 §3.1), 554 stays to answer QUIT (v3 LOOP). */
  #bannerReply(reply: Reply, close: boolean): void {
    if (reply.code !== 421 && !close) this.#loop = reply
    this.#conn.submit({ type: 'banner', reply })
    if (close) this.#close('refused at connect')
  }

  /** A PTR record or a lookup_rdns plugin may name anything, and the name reaches the Received field. */
  #rdnsHost(name: string): string {
    if (isHostOrAddress(name)) return name
    this.#log.info(`ignoring invalid rDNS name: ${JSON.stringify(name)}`)
    return 'Unknown'
  }

  async #reverse(): Promise<string> {
    const ip = this.session.remote.ip
    try {
      const { promises } = await import('node:dns')
      const names = await promises.reverse(ip)
      return names[0] ?? 'Unknown'
    } catch (err) {
      const code = (err as { code?: string }).code
      return code === 'ENOTFOUND' || code === 'ENODATA' ? 'NXDOMAIN' : 'DNSERROR'
    }
  }

  async closed(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const s = this.session
    s.state.phase = states.DISCONNECTED
    s.remote.closed = true
    this.#rt.kernel.abort(s)
    this.#sasl?.abort()
    // v3 (connection.js disconnect()) runs reset_transaction with the transaction bound, then disconnect, also after
    // QUIT, an idle timeout or a socket error; one already running for it is not run again
    if (s.transaction) {
      if (this.#resetting) this.#endTransaction('aborted')
      else await this.#runReset('aborted')
    }
    this.#rt.kernel.observe('disconnect', s)
    if (this.#conn.log.isLevelEnabled('notice'))
      this.#log.notice(
        `disconnect ip=${s.remote.ip} rdns=${s.remote.host ?? ''} helo=${s.state.hello.host ?? ''} relay=${s.relaying ? 'Y' : 'N'} early=${s.state.earlyTalker ? 'Y' : 'N'} txns=${s.transactionCount} rcpts=${s.state.rcptCount.accept}/${s.state.rcptCount.tempfail}/${s.state.rcptCount.reject} msgs=${s.state.msgCount.accept}/${s.state.msgCount.tempfail}/${s.state.msgCount.reject} errors=${s.errors} time=${((Date.now() - s.startedAt) / 1000).toFixed(3)}`,
      )
    if (channels.sessionEnd.hasSubscribers)
      channels.sessionEnd.publish({
        session: s.id,
        durationMs: Date.now() - s.startedAt,
        protocol: s.protocol,
      })
  }

  // --- events

  onEvent(ev: SessionEvent): void | Promise<void> {
    switch (ev.type) {
      case 'command':
        this.#pending = true
        this.#legacyReplied = false
        this.session.state.currentLine = ev.raw
        if (this.#loop !== null && ev.command.verb !== 'QUIT') {
          // RFC 5321 §3.1: after a 554 greeting the server waits for QUIT and answers 503 to anything else
          const loop = this.#loop
          return this.#submit(loop.code >= 500 ? { ...loop, code: 503, enhanced: '5.5.1' } : loop)
        }
        return this.#command(ev.command)
      case 'data':
        return this.#data(ev.bytes, ev.last)
      case 'auth-response':
        this.#pending = true
        return this.#authStep(ev.response)
      case 'tls':
        return this.#tlsUp(ev.tls)
      case 'protocol-error':
        // v3 logs this refusal at notice level and does not count it as an error
        if (ev.error === 'pipelined-after-data') {
          this.#log.notice(`refused a line pipelined after end of DATA: ${ev.raw}`)
          return
        }
        if (ev.error === 'no-valid-recipients') {
          this.#log.notice(`${ev.raw} with no valid recipients`)
          return
        }
        if (ev.error === 'message-too-large' && this.session.transaction) this.session.transaction.tooLarge = true
        if (ev.error === 'early-talker') this.session.state.earlyTalker = true
        this.session.state.errors++
        this.#log.info(`protocol error ${ev.error}${ev.raw === undefined ? '' : `: ${ev.raw}`}`)
        return
      case 'closed':
        return this.closed()
    }
  }

  #command(c: SmtpCommand): void | Promise<void> {
    switch (c.verb) {
      case 'EHLO':
      case 'HELO':
      case 'LHLO':
        return this.#hello(c.verb, c.invalid ? this.#invalidHello(c.verb, c.host) : c.host)
      case 'MAIL':
        return this.#mail(c.from.raw, c.params)
      case 'RCPT':
        return this.#rcpt(c.to.raw, c.params)
      case 'DATA':
        return this.#dataCommand()
      case 'BDAT':
        return this.#bdat(c.size, c.last)
      case 'RSET':
        return this.#rset()
      case 'NOOP':
        return this.#simple('noop', [])
      case 'QUIT':
        return this.#quit()
      case 'VRFY':
        return this.#simple('vrfy', [c.argument])
      case 'STARTTLS':
        return this.#submit(r(220, '2.0.0', 'Go ahead.'), 'starttls')
      case 'AUTH':
        return this.#auth(c.mechanism, c.initialResponse)
      case 'UNKNOWN':
        if (c.name.toUpperCase() === 'XCLIENT') return this.#xclient(c.rest)
        // the listener reads a PROXY header before the session starts; a PROXY line now came from the client
        if (c.name.toUpperCase() === 'PROXY') {
          const why = this.session.proxy ? 'PROXY already applied' : 'PROXY not allowed'
          return this.#submit(r(421, '4.7.0', why), 'close')
        }
        return this.#unrecognized(c.name, c.rest)
      // RFC 5321 §4.1.1.8: HELP answers 214, as in v3
      case 'HELP':
        return this.#submit(r(214, '2.0.0', 'See https://haraka.github.io'))
      case 'EXPN':
        return this.#unrecognized(c.verb, c.argument)
    }
  }

  async #simple(hook: 'noop' | 'vrfy', args: readonly unknown[]): Promise<void> {
    const out =
      hook === 'noop'
        ? await this.#rt.kernel.decide('noop', this.session)
        : await this.#rt.kernel.decide('vrfy', this.session, args[0] as string)
    this.#answer(hook, out.decision, out.decidedBy)
  }

  /** Sends the mapped reply and applies the effects the caller does not handle itself. */
  #answer(
    hook: RespondHook,
    decision: Decision | undefined,
    decidedBy: DecidedBy | null,
    rcpt?: Address,
    queueId?: string,
  ) {
    const m = mapReply(hook, decision, this.#vars(rcpt), queueId)
    this.#record(hook, decision, decidedBy, m.reply)
    if (m.effects.includes('errors++')) this.session.state.errors++
    if (m.reply !== null) this.#submit(m.reply, m.close ? 'close' : undefined)
    return m
  }

  async #unrecognized(verb: string, rest: string): Promise<void> {
    // `auth = none`: the engine hands AUTH on as an unknown command, and no plugin may answer it, as a v3 auth
    // plugin's unrecognized_command hook does for its own AUTH
    if (verb.toUpperCase() === 'AUTH' && this.#rt.settings.auth === 'none') {
      this.#answer('unrecognized_command', undefined, null)
      return
    }
    const out = await this.#rt.kernel.decide('unrecognized_command', this.session, verb, rest)
    if (this.#legacyReplied || !this.#pending) return
    if (out.decision?.action === 'reply' && out.decision.reply.code !== 0) {
      this.#record('unrecognized_command', out.decision, out.decidedBy, out.decision.reply)
      return this.#submit(out.decision.reply, out.decision.disconnect ? 'close' : undefined)
    }
    // RFC 5321 §3.5.2: EXPN is a known command this server does not implement
    if (verb === 'EXPN' && mapReply('unrecognized_command', out.decision).effects.includes('errors++')) {
      const notImplemented = r(502, '5.5.1', 'Command not implemented')
      this.#record('unrecognized_command', out.decision, out.decidedBy, notImplemented)
      this.session.state.errors++
      return this.#submit(notImplemented)
    }
    const m = this.#answer('unrecognized_command', out.decision, out.decidedBy)
    if (m.reply === null && this.#pending) this.#submit(r(500, '5.5.1', 'Unrecognized command'))
  }

  /** v3 #3724: the engine passes an invalid name on only on submission ports or with `invalid_helo=accept`; the client's address stands in. */
  #invalidHello(verb: string, host: string): string {
    this.#log.info(`ignoring invalid ${verb} name: ${JSON.stringify(host)}`)
    // a client may greet again and again: one fail per session keeps the results bounded
    if (!this.session.results.has('helo', 'fail', 'invalid_host'))
      this.session.results.add('helo', { fail: 'invalid_host' })
    return addressLiteral(this.session.remote.ip)
  }

  async #hello(verb: 'EHLO' | 'HELO' | 'LHLO', host: string): Promise<void> {
    const s = this.session
    await this.#resetTransaction()
    s.state.hello = { verb, host }
    s.state.esmtp = verb !== 'HELO'
    const out =
      verb === 'HELO' ? await this.#rt.kernel.decide('helo', s, host) : await this.#rt.kernel.decide('ehlo', s, host)
    const hook = verb === 'HELO' ? 'helo' : 'ehlo'
    // v3 helo_respond/ehlo_respond have no DISCONNECT case: it takes the default, so the hello stands and is answered
    if (out.decision && out.decision.action !== 'accept' && legacyVerdictOf(out.decision) !== 'DISCONNECT') {
      s.state.hello = { verb: null, host: null }
      s.state.esmtp = false
      this.#answer(hook, out.decision, out.decidedBy)
      return
    }
    this.#record(hook, out.decision, out.decidedBy, null)
    const greeting = `${s.local.host} Hello ${s.remote.host ?? 'Unknown'} [${s.remote.ip}], ${this.#rt.settings.heloText}`
    if (verb === 'HELO') return this.#submit(r(250, undefined, greeting))
    const caps = await this.#rt.kernel.transform('capabilities', s, advertise(this.#rt.extensions, s))
    const noAuth = this.#rt.settings.auth === 'none'
    // RFC 3207 §4.2 (v3 #3718): AUTH waits for TLS, also when a v3 auth plugin's capabilities hook offers it sooner;
    // the SASL service applies auth.ini plaintext_without_tls. `auth = none` offers AUTH nowhere on this listener,
    // whatever a capabilities hook adds: unadvertised, the engine answers AUTH as an unknown command.
    const legacy = this.#rt.sasl === null && !noAuth ? this.#legacyAuth() : null
    const offerAuth = !noAuth && (legacy === null || legacy.mechanisms(this.#saslContext()).length > 0)
    const value = offerAuth ? caps.value : caps.value.filter((c) => !/^AUTH(?: |$)/i.test(c))
    s.state.capabilities = value
    s.state.pipelining = value.includes('PIPELINING')
    this.#submit(r(250, undefined, greeting, ...value))
  }

  #resetTransaction(): MaybePromise<void> {
    if (this.session.transaction === null) return
    return this.#runReset('reset')
  }

  /** v3 plugins' `reset_transaction` hooks read `connection.transaction`: it ends once they are done. */
  #runReset(outcome: TransactionOutcome): MaybePromise<void> {
    const hooks = this.#rt.kernel.lifecycle('reset_transaction', this.session)
    if (!(hooks instanceof Promise)) return this.#endTransaction(outcome)
    this.#resetting = true
    return hooks.then(() => {
      this.#resetting = false
      this.#endTransaction(outcome)
    })
  }

  #endTransaction(outcome: TransactionOutcome): void {
    const txn = this.session.transaction
    // a disconnect ended it already (`closed`)
    if (txn === null) return
    void txn.body?.dispose()
    this.#noRoom = false
    this.#rt.explained(txn.id, { decisions: txn.decisions, changes: txn.changes.entries })
    channels.txnEnd.publish({ txn: txn.id, outcome })
    this.session.end()
    this.#rebind(undefined)
  }

  async #mail(raw: string, params: Readonly<Record<string, string | true>>): Promise<void> {
    const s = this.session
    // RFC 6409 §4.3: authorization established another way (a relay ACL plugin) stands in for AUTH, as in v3
    if (this.#rt.settings.auth === 'required' && s.auth === null && !s.relaying) {
      return this.#submit(r(530, '5.7.0', 'Authentication required'))
    }
    let from: Address
    try {
      from = toAddress(raw, this.#rt.settings.postel)
    } catch (err) {
      return this.#submit(r(501, '5.1.7', `Invalid MAIL FROM address <${raw}>: ${pathError(raw, err as Error)}`))
    }
    // the parser takes a bare <postmaster>, which RFC 5321 §4.1.1.3 allows only in RCPT TO; a reverse-path (§4.1.2)
    // is <> or has a domain
    if (!from.isNull() && !from.host) {
      return this.#submit(r(501, '5.1.7', `Invalid MAIL FROM address <${raw}>: a domain is required`))
    }
    const refused = await this.#checkSender((sub, signal) => checkMailFrom(sub, raw, signal))
    if (refused !== null) return this.#submit(refused)
    const txn = s.begin()
    this.#rt.sessionOf.set(txn, s)
    txn.mailFrom = from
    txn.mailParams = params
    this.#rebind(txn.id)
    channels.txnStart.publish({ session: s.id, txn: txn.id })
    const out = await this.#rt.kernel.decide('mail', txn, from, params)
    const m = this.#answer('mail', out.decision, out.decidedBy)
    if (m.reply === null || m.reply.code >= 300) {
      if (m.reply === null) this.#submit(r(250, '2.1.0', `${from.format()} OK`))
      else await this.#resetTransaction()
    }
  }

  async #rcpt(raw: string, params: Readonly<Record<string, string | true>>): Promise<void> {
    const s = this.session
    const txn = s.transaction as SmtpTransaction
    let rcpt: Address
    try {
      rcpt = toAddress(raw, this.#rt.settings.postel)
    } catch (err) {
      return this.#submit(r(501, '5.1.3', `Invalid RCPT TO address <${raw}>: ${pathError(raw, err as Error)}`))
    }
    const postmaster = !rcpt.host && String(rcpt.user).toLowerCase() === 'postmaster'
    if (postmaster) {
      // looked up at each RCPT: domains come and go at runtime
      const first = this.#rt.settings.postmaster === null ? await this.#rt.rules.firstDomain(this.#conn.signal) : null
      rcpt = toAddress(this.#rt.settings.postmaster ?? `postmaster@${first ?? this.#rt.settings.me}`)
    }
    const list = txn.legacy.rcpt_to as Address[]
    const start = list.length
    let expansion: Expansion | null = null
    let target: Target = { address: rcpt }
    for (;;) {
      const before = list.slice()
      txn.meta.set(target.address, { params, status: 'pending', scopeDomain: null })
      list.push(target.address)
      const out = await withSkipped(txn, target.skip, async () =>
        this.#rt.kernel.decide('rcpt', txn, txn.recipientOf(target.address) as never),
      )
      // a rcpt plugin may replace the recipient it was given (v3 aliases does), not remove it or any before it; a
      // refusal it also returned still answers, as v3 does
      if (list.length <= before.length || before.some((a, i) => list[i] !== a)) {
        list.splice(0, list.length, ...before)
        const action = out.decision?.action
        if (action !== 'reject' && action !== 'tempfail' && action !== 'disconnect') {
          const lost = tempfail(451, '4.3.0', 'Requested action aborted: local error in processing')
          return this.#rcptRefused(txn, rcpt, start, lost, out.decidedBy, 'removed by a rcpt plugin')
        }
      }
      const { decision, decidedBy } =
        out.decision === undefined
          ? await this.#defaultRcpt(txn, target.address, postmaster && expansion === null)
          : out
      const accepted =
        decision?.action === 'accept' && (decidedBy?.plugin !== 'core' || !(decision as { text?: unknown }).text)
      if (accepted && decision.targets !== undefined) {
        list.pop()
        expansion ??= new Expansion(list, this.#rt.settings.rcptTargets)
        const refused = expansion.expand(target, decision.targets, decidedBy?.plugin ?? 'core')
        if (refused !== undefined) {
          const deferral = tempfail(451, '4.3.0', `Local error with ${rcpt.format()}, try later`)
          return this.#rcptRefused(txn, rcpt, start, deferral, decidedBy, refused)
        }
      } else if (accepted) {
        const suppressed = await this.#suppressed(txn, target.address)
        if (suppressed !== null) {
          const of = expansion === null ? undefined : target.address
          return this.#rcptRefused(txn, rcpt, start, suppressed.decision, suppressed.decidedBy, 'suppressed', of)
        }
        this.#record('rcpt', decision, decidedBy, null)
        if (expansion === null) return this.#rcptAccepted(txn, rcpt, start)
      } else if (expansion === null) {
        const m = this.#answer('rcpt', decision, decidedBy, rcpt)
        return this.#rcptDone(txn, rcpt, start, m.reply as Reply)
      } else {
        return this.#rcptRefused(txn, rcpt, start, decision, decidedBy, 'refused', target.address)
      }
      const next = expansion.next()
      if (next === undefined) {
        if (list.length > start || expansion.covered) return this.#rcptAccepted(txn, rcpt, start)
        const none = reject(550, '5.1.1', `I cannot deliver mail for ${rcpt.format()}`)
        return this.#rcptRefused(txn, rcpt, start, none, decidedBy, 'expands to no targets')
      }
      target = next
    }
  }

  async #rcptAccepted(txn: SmtpTransaction, rcpt: Address, start: number): Promise<void> {
    const ok = await this.#rt.kernel.decide('rcpt_ok', txn, txn.recipientOf(rcpt) as never)
    const m = this.#answer('rcpt_ok', ok.decision, ok.decidedBy, rcpt)
    this.#rcptDone(txn, rcpt, start, m.reply as Reply)
  }

  /**
   * Refuses the client's recipient for `reason`. A target's refusal is answered with the reply's code, but the text
   * names the recipient the client sent: an alias's targets are none of the client's business.
   */
  #rcptRefused(
    txn: SmtpTransaction,
    rcpt: Address,
    start: number,
    decision: Decision | undefined,
    decidedBy: DecidedBy | null,
    reason: string,
    target?: Address,
  ): void {
    this.#log.notice(`recipient ${rcpt.format()} ${target ? `target ${target.format()} ` : ''}${reason}`)
    const m = mapReply('rcpt', decision, this.#vars(rcpt))
    const base = m.reply as Reply
    const reply =
      target === undefined || decision === undefined ? base : { ...base, lines: [`recipient ${rcpt.format()} denied`] }
    this.#record('rcpt', decision, decidedBy, reply)
    if (m.effects.includes('errors++')) this.session.state.errors++
    this.#submit(reply, m.close ? 'close' : undefined)
    this.#rcptDone(txn, rcpt, start, reply)
  }

  /** Built-in relay rules (07 §4.1): relaying sessions may send anywhere; others only to our domains and users. */
  async #defaultRcpt(
    txn: SmtpTransaction,
    rcpt: Address,
    isPostmaster: boolean,
  ): Promise<{ decision: Decision | undefined; decidedBy: DecidedBy | null }> {
    const s = this.session
    const by = (reason: DecidedBy['reason']): DecidedBy => ({
      plugin: 'core',
      hook: 'rcpt',
      kind: 'decide',
      scope: { kind: 'server', name: '*' },
      reason,
      at: Date.now(),
    })
    if (s.relaying) return { decision: { action: 'accept' }, decidedBy: by('default') }
    const srs = this.#rt.srs
    if (srs !== null && /^SRS[01][=+-]/i.test(String(rcpt.user)) && String(rcpt.host).toLowerCase() === srs.domain) {
      // a bounce to a sender we rewrote when forwarding: it goes back to the original sender
      const original = srsLookup(rcpt.address, srs)
      if (original === null) {
        return {
          decision: {
            action: 'reject',
            code: 550,
            enhanced: '5.1.1',
            text: `${rcpt.format()} Invalid or expired SRS address`,
          },
          decidedBy: by('default'),
        }
      }
      if (!original.verified && (this.#rt.services.find(dsnReporterRef)?.unverified ?? 'drop') === 'drop') {
        this.#log.notice(`bounce to ${original.address} refused: the forwarded message's sender was not verified`)
        return {
          decision: {
            action: 'reject',
            code: 550,
            enhanced: '5.7.1',
            text: `${rcpt.format()} Bounces to this address are not relayed`,
          },
          decidedBy: by('default'),
        }
      }
      const list = txn.legacy.rcpt_to as Address[]
      // the original sender may be long too (an SRS address of another forwarder): parsed as the bounce address was
      const to = toAddress(original.address, this.#rt.settings.postel)
      txn.envelope.replaceRecipient(list.lastIndexOf(rcpt), to)
      ;(txn.meta.get(to) as RecipientMeta).status = 'accepted'
      return { decision: { action: 'accept' }, decidedBy: by('default') }
    }
    const signal = this.#conn.signal
    const host = String(rcpt.host).toLowerCase()
    const kind = await this.#rt.rules.domain(host, signal)
    // RFC 5321 §4.5.1: <Postmaster> MUST be accepted, wherever it points
    if (kind === null)
      return isPostmaster
        ? { decision: { action: 'accept' }, decidedBy: by('default') }
        : { decision: undefined, decidedBy: null }
    if (kind === 'local' && !(await this.#rt.rules.exists(rcpt.address, signal))) {
      return {
        decision: { action: 'reject', code: 550, enhanced: '5.1.1', text: `${rcpt.format()} No such user here` },
        decidedBy: by('default'),
      }
    }
    if (kind === 'local') {
      const refused = await this.#refusal(rcpt, null)
      if (refused !== null) return { decision: refusalDecision(refused), decidedBy: by('default') }
    }
    ;(txn.meta.get(rcpt) as RecipientMeta).scopeDomain = host as DomainName
    return { decision: { action: 'accept' }, decidedBy: by('default') }
  }

  /**
   * Relayed mail to an address on the suppression list (the `suppression` service): a 550 to refuse, or, with
   * suppression.ini `action = drop`, null after marking the recipient for the queue step to drop. A list that cannot be
   * read defers the recipient: sending to someone who complained or unsubscribed is the worse failure.
   */
  async #suppressed(
    txn: SmtpTransaction,
    address: Address,
  ): Promise<{ decision: Decision; decidedBy: DecidedBy } | null> {
    const list = txn.relaying ? this.#rt.services.find(suppressionListRef) : undefined
    if (list === undefined) return null
    const decidedBy: DecidedBy = {
      plugin: 'core',
      hook: 'rcpt',
      kind: 'decide',
      scope: { kind: 'server', name: '*' },
      reason: 'default',
      at: Date.now(),
    }
    let entry: SuppressionEntry | null | undefined
    try {
      ;[entry] = await list.check(txn.tenant, [address.address], this.#conn.signal)
    } catch (err) {
      this.#log.error(`suppression list check failed: ${(err as Error).message}`, err as Error)
      return { decision: tempfail(451, '4.3.0', 'Suppression list unavailable, try again later'), decidedBy }
    }
    if (!entry) return null
    if (list.action === 'drop') {
      this.#log.info(`recipient ${address.format()} suppressed (${entry.reason}): dropped`)
      txn.dropped.add(address)
      return null
    }
    const text = `${address.format()} is on the suppression list (${entry.reason})`
    return { decision: reject(550, '5.7.1', text), decidedBy }
  }

  /** What the delivery step would certainly refuse; a failing check refuses nothing. */
  async #refusal(
    rcpt: Address,
    message: PendingMessage | (() => Promise<PendingMessage>) | null,
    size?: number,
  ): Promise<Reply | null> {
    const check = this.#rt.services.find(recipientCheckRef)
    if (check === undefined) return null
    try {
      return await check.refusal({
        rcpt,
        message,
        ...(size !== undefined ? { size } : {}),
        log: this.#log,
        signal: this.#conn.signal,
      })
    } catch (err) {
      this.#log.warn(`recipient check for ${rcpt.address} failed, accepting: ${(err as Error).message}`)
      return null
    }
  }

  /** True when a `queue` hook has a handler: it takes the message, not direct local delivery. */
  #hasQueuePlugin(): boolean {
    const k = this.#rt.kernel
    return typeof k.plans === 'function' && k.plans().some((p) => p.hook === 'queue' && p.entries.length > 0)
  }

  /**
   * End of DATA for one local recipient on an unauthenticated session: refused now when delivery would refuse it
   * (quota with the message size, the recipient's Sieve reject/ereject, RFC 5429 §2.1.1), so no bounce follows.
   * Transactions with more recipients are accepted and refusals at delivery go through the DSN rule.
   */
  async #refusedAtData(txn: SmtpTransaction): Promise<boolean> {
    const accepted = txn.rcpts.filter((r) => r.status === 'accepted')
    const rcpt = accepted[0]
    if (txn.relaying || accepted.length !== 1 || rcpt === undefined) return false
    const check = this.#rt.services.find(recipientCheckRef)
    if (check === undefined) return false
    const direct = this.#rt.services.find(directDeliverRef)
    if (direct?.enabled() && !this.#hasQueuePlugin()) {
      const notify = typeof rcpt.params.NOTIFY === 'string' ? rcpt.params.NOTIFY.toUpperCase() : ''
      if (!notify.includes('SUCCESS')) return false
    }
    if ((await this.#rt.rules.domain(String(rcpt.address.host).toLowerCase(), this.#conn.signal)) !== 'local')
      return false
    const body = txn.body as MessageBody
    // the check reads the message through the body's stream (in memory or spooled), never a buffered copy
    const loadMessage = async (): Promise<PendingMessage> => ({
      mailFrom: txn.mailFrom as Address,
      notes: jsonNotes(txn.notes.legacy),
      size: body.size,
      open: async () => body.stream(),
    })
    const refused = await this.#refusal(rcpt.address, loadMessage, body.size)
    if (refused === null) return false
    this.#log.info(`message refused for ${rcpt.address.address}: ${refused.code} ${refused.lines.join(' ')}`)
    this.#submit(refused)
    await this.#finish('rejected')
    return true
  }

  /** Counts the reply; on a refusal, removes what this RCPT added to `rcpt_to` (the recipient, or its targets). */
  #rcptDone(txn: SmtpTransaction, rcpt: Address, start: number, reply: Reply): void {
    const s = this.session
    const ok = reply.code < 300
    const action = ok ? 'accept' : reply.code < 500 ? 'tempfail' : 'reject'
    s.state.rcptCount[action]++
    txn.legacy.rcpt_count[action]++
    const status = ok ? 'accepted' : action === 'tempfail' ? 'tempfailed' : 'rejected'
    const list = txn.legacy.rcpt_to as Address[]
    for (const a of [rcpt, ...list.slice(start)]) {
      const m = txn.meta.get(a)
      if (m !== undefined) m.status = status
    }
    if (!ok) list.splice(start)
    // a recipient the message already has is accepted, not added twice
    else if (list.length === start + 1 && list.slice(0, start).some((a) => sameMailbox(a, list[start] as Address)))
      list.pop()
  }

  async #dataCommand(): Promise<void> {
    const txn = this.session.transaction as SmtpTransaction
    const out = await this.#rt.kernel.decide('data', txn)
    const m = this.#answer('data', out.decision, out.decidedBy)
    if (m.reply !== null && m.reply.code === 354) txn.startBody(this.#rt.spool, this.#rt.bodies)
    else if (m.reply === null) {
      txn.startBody(this.#rt.spool, this.#rt.bodies)
      this.#submit(r(354, undefined, 'go ahead, make my day'))
    } else await this.#resetTransaction()
  }

  #bdat(size: number, last: boolean): void | Promise<void> {
    const txn = this.session.transaction as SmtpTransaction
    if (txn.body === null) txn.startBody(this.#rt.spool, this.#rt.bodies)
    // RFC 3030 §2: the reply to a non-final chunk is written once the chunk is read; the final one follows DATA's
    if (!last) return this.#submit(r(250, '2.0.0', `${size} octets received`))
  }

  #data(bytes: Uint8Array, last: boolean): void | Promise<void> {
    const txn = this.session.transaction as SmtpTransaction
    if (last) {
      this.#pending = true
      return this.#endOfData(txn)
    }
    if (txn.tooLarge || this.#noRoom) return
    // RFC 6152 §3: a relay must not hand 8-bit data to a peer without 8BITMIME, so the item says what it holds
    if (!isAscii(bytes) && !EIGHT_BIT.has(String(txn.mailParams.BODY).toUpperCase()))
      txn.mailParams = { ...txn.mailParams, BODY: '8BITMIME' }
    const body = txn.body as MessageBody
    if (!body.push(bytes)) {
      this.#noRoom = true
      this.#log.warn(
        `message memory full (${this.#rt.bodies.used} of ${this.#rt.bodies.max} bytes): 452 at end of data`,
      )
      return
    }
    // the disk is slower than the client: stop reading until the spool has written half its window
    this.#spoolPause.check(body.spool)
  }

  async #endOfData(txn: SmtpTransaction): Promise<void> {
    const s = this.session
    const { kernel, settings } = this.#rt
    txn.legacy.data_bytes = (txn.body as MessageBody).size
    if (this.#noRoom) {
      this.#submit(r(452, '4.3.1', 'Insufficient system storage, try again later'))
      return this.#finish('tempfailed')
    }
    if (txn.tooLarge) {
      this.#log.notice(`Incoming message exceeded max size of ${settings.maxMessageBytes}`)
      const out = await kernel.decide('max_data_exceeded', txn)
      this.#answer('max_data_exceeded', out.decision, out.decidedBy)
      return this.#finish('rejected')
    }
    await txn.finishBody()
    const spoolError = (txn.body as MessageBody).failed
    if (spoolError !== null) {
      this.#log.error(`message spool failed: ${spoolError.message}`, spoolError)
      this.#submit(r(452, '4.3.1', 'Insufficient system storage, try again later'))
      return this.#finish('tempfailed')
    }
    const headers = txn.headers
    if (headers.get('received').length > settings.maxReceived) {
      this.#submit(r(550, '5.4.6', 'Too many received headers - possible mail loop'))
      return this.#finish('rejected')
    }
    const refused = await this.#checkSender((sub, signal) => checkHeaders(sub, headers, signal))
    if (refused !== null) {
      this.#submit(refused)
      return this.#finish(refused.code < 500 ? 'tempfailed' : 'rejected')
    }
    // RFC 8601 §5: on every listener, a field claiming this server is forged. Renamed in place, it stays evidence for
    // the checks and filters, while readers trust only Authentication-Results, the topmost of which is ours
    const id = settings.authservId()
    const forged = headers.rename('Authentication-Results', ORIGINAL_AR, (v) => authservId(v) === id)
    if (forged > 0) {
      txn.results.add('auth_results', { fail: 'forged_own_ar', forged })
      txn.notes.set(forgedOwnArNote, forged)
      this.#log.info(`${forged} forged Authentication-Results claiming ${id}: renamed to ${ORIGINAL_AR}`)
    }
    if (settings.cleanAuthResults) {
      for (const v of headers.get('Authentication-Results')) headers.add(ORIGINAL_AR, v)
      headers.remove('Authentication-Results')
    }
    headers.prepend('Authentication-Results', sessionAuthResults(id, s.auth !== null))
    const ar = s.connection.auth_results()
    if (ar !== '') headers.add('Authentication-Results', ar)
    if (settings.addReceived) headers.prepend('Received', this.#received(txn))
    if (!(await this.#filterBody(txn))) return
    await txn.parseLegacyBody()
    const post = await kernel.decide('data_post', txn)
    if (post.decision?.action === 'discard' || post.decision?.action === 'quarantine') {
      this.#record('data_post', post.decision, post.decidedBy, null)
      this.#log.info(`message ${post.decision.action}ed by ${post.decidedBy?.plugin}`)
      this.#submit(r(250, '2.0.0', queueReply(undefined, txn.id as string)))
      return this.#finish('queued')
    }
    const m = mapReply('data_post', post.decision)
    if (m.reply !== null) {
      this.#record('data_post', post.decision, post.decidedBy, m.reply)
      this.#submit(m.reply, m.close ? 'close' : undefined)
      return this.#finish(m.reply.code < 500 ? 'tempfailed' : 'rejected')
    }
    this.#record('data_post', post.decision, post.decidedBy, null)
    recordSenderAuth(s, txn)
    if (await this.#refusedAtData(txn)) return
    await this.#queue(txn)
  }

  /**
   * The body filters, v3 plugins' banner and `add_body_filter`s, then the `body_filter` hook, before data_post: v3
   * applied them as the message arrived, so its data_post plugins read the filtered message, and our DKIM signature
   * and ARC seal (data_post, queue_outbound) cover it. False: answered.
   */
  async #filterBody(txn: SmtpTransaction): Promise<boolean> {
    const { kernel, settings } = this.#rt
    let outcome: FilterOutcome
    try {
      outcome = await runBodyFilters(kernel, txn, settings.maxMessageBytes, this.#conn.signal)
    } catch (err) {
      if (this.#closed) return false
      if (err instanceof FilterRefused) {
        const d = err.decision as Tempfail
        const lines = typeof d.text === 'string' ? [d.text] : d.text
        const reply: Reply =
          d.enhanced === undefined ? { code: d.code, lines } : { code: d.code, enhanced: d.enhanced, lines }
        this.#record('body_filter', d, err.decidedBy, reply)
        this.#submit(reply)
      } else {
        this.#log.error(`body filter failed: ${(err as Error).message}`, err as Error)
        this.#submit(r(451, '4.3.0', 'Message filtering failed, try later'))
      }
      await this.#finish('tempfailed')
      return false
    }
    if (outcome === 'too-large')
      this.#log.warn(`body filters would make the message over ${settings.maxMessageBytes} bytes: kept as received`)
    else if (outcome === 'no-room') this.#log.warn('no room to store the filtered message: kept as received')
    return true
  }

  /** The queue step: a queue hook that takes the message takes every recipient but those suppression dropped. */
  async #queue(txn: SmtpTransaction): Promise<void> {
    // RFC 5321 §6.1: the message is ours only once the client has our 250; one that left before it sends it again, and
    // a check its disconnect cut short has decided nothing
    if (this.#closed) return
    const { kernel } = this.#rt
    const rcpts = txn.legacy.rcpt_to as Address[]
    if (rcpts.some((a) => txn.dropped.has(a))) {
      this.#log.info(
        `dropped ${rcpts
          .filter((a) => txn.dropped.has(a))
          .map((a) => a.address)
          .join(', ')}: suppressed`,
      )
      txn.legacy.rcpt_to = rcpts.filter((a) => !txn.dropped.has(a))
      if (txn.legacy.rcpt_to.length === 0) {
        const receipt = { id: txn.id as string }
        return this.#queued(txn, receipt, queueReply(undefined, txn.id as string))
      }
    }
    const hook = txn.relaying ? 'queue_outbound' : 'queue'
    const out = hook === 'queue' ? await kernel.provide('queue', txn) : await kernel.provide('queue_outbound', txn)
    if (this.#closed) return
    let receipt: QueueReceipt | undefined = out.value
    if (out.decision !== undefined && receipt === undefined) {
      if (out.decision.action === 'discard' || out.decision.action === 'quarantine') {
        this.#record(hook, out.decision, out.decidedBy, null)
        this.#submit(r(250, '2.0.0', queueReply(undefined, txn.id as string)))
        return this.#finish('queued')
      }
      const m = this.#answer(hook, out.decision, out.decidedBy, undefined, txn.id as string)
      // a verdict with no reply of its own (v3 queue_outbound DISCONNECT) leaves the default delivery to run
      if (m.reply !== null) return this.#finish(m.reply.code < 500 ? 'tempfailed' : 'rejected')
    }
    if (receipt === undefined) {
      let onlyRcpts: readonly Recipient[] | undefined
      const direct = hook === 'queue' ? this.#rt.services.find(directDeliverRef) : undefined
      if (direct?.enabled()) {
        try {
          const res = await tryDirectLocal(direct, this.session, txn, this.#rt.rules, this.#conn.signal)
          if (res.kind === 'delivered') {
            receipt = res.receipt
          } else if (res.kind === 'rejected') {
            this.#log.info(`direct local delivery refused: ${res.reply.code} ${res.reply.lines.join(' ')}`)
            this.#submit(res.reply)
            return this.#finish('rejected')
          } else if (res.remaining !== null) {
            onlyRcpts = res.remaining
          }
        } catch (err) {
          this.#log.error(`direct local delivery aborted: ${(err as Error).message}`, err as Error)
          this.#submit(r(451, '4.3.0', 'Delivery failed, try later'))
          return this.#finish('tempfailed')
        }
      }
      if (receipt === undefined) {
        // inbound mail goes to the delivery step; without one it gets v3's 451, as no queue hook took it
        const enqueue = hook === 'queue' && !this.#rt.rules.localDelivery ? null : this.#rt.rules.enqueue
        if (enqueue === null) {
          this.#answer('queue', undefined, null, undefined, txn.id as string)
          return this.#finish('tempfailed')
        }
        // v3 ran it in outbound.send_trans_email, which relayed mail reaches
        if (hook === 'queue_outbound') {
          const pre = await kernel.lifecycle('pre_send_trans_email', txn, txn)
          if (pre.decision) {
            const m = this.#answer(hook, pre.decision, pre.decidedBy)
            return this.#finish(m.reply !== null && m.reply.code < 500 ? 'tempfailed' : 'rejected')
          }
        }
        if (this.#closed) return
        try {
          receipt = await enqueue(this.session, txn, this.#conn.signal, onlyRcpts)
        } catch (err) {
          this.#log.error(`queue failed: ${(err as Error).message}`, err as Error)
          this.#submit(r(451, '4.3.0', 'Queuing failed, try later'))
          return this.#finish('tempfailed')
        }
      }
    }
    return this.#queued(txn, receipt, queueReply(receipt.text, txn.id as string))
  }

  /** The 250, then the `queue_ok` observers; the transaction ends when they and `reset_transaction` have run. */
  #queued(txn: SmtpTransaction, receipt: QueueReceipt, reply: string): MaybePromise<void> {
    this.#submit(r(250, '2.0.0', reply))
    const observed = this.#rt.kernel.observe('queue_ok', txn, receipt, reply)
    return observed instanceof Promise ? observed.then(() => this.#finish('queued')) : this.#finish('queued')
  }

  #finish(outcome: 'queued' | 'rejected' | 'tempfailed'): MaybePromise<void> {
    const s = this.session
    const key = outcome === 'queued' ? 'accept' : outcome === 'tempfailed' ? 'tempfail' : 'reject'
    s.state.msgCount[key]++
    const txn = s.transaction
    if (txn) {
      if (this.#conn.log.isLevelEnabled('notice'))
        this.#log.notice(
          `message mid=${txn.headers.first('Message-ID') ?? ''} size=${(txn.body as MessageBody).size} rcpts=${txn.legacy.rcpt_count.accept}/${txn.legacy.rcpt_count.tempfail}/${txn.legacy.rcpt_count.reject} from=${(txn.mailFrom as Address).format()} ${outcome}`,
        )
      if (channels.message.hasSubscribers)
        channels.message.publish({
          session: s.id,
          txn: txn.id,
          bytes: (txn.body as MessageBody).size,
          outcome,
        })
    }
    // `closed` ran reset_transaction for a transaction still open at the disconnect
    if (this.#closed) return
    return this.#runReset(outcome)
  }

  /**
   * RFC 5321 §4.4 trace field, v3's wording (connection.js received_line) and RFC 3848 protocol names. After a MAIL
   * with SMTPUTF8 the protocol is one of RFC 6531 §4.3's `UTF8SMTP*` values and the sender's domain a U-label (§3.7.3).
   */
  #received(txn: SmtpTransaction): string {
    const s = this.session
    const utf8 = txn.mailParams.SMTPUTF8 === true
    let proto = utf8 ? 'UTF8SMTP' : s.state.hello.verb === 'HELO' ? 'SMTP' : 'ESMTP'
    if (s.tls) proto += 'S'
    if (s.auth) proto += 'A'
    const tls = s.tls ? `\r\n\ttls ${s.tls.cipher}` : ''
    const remote = `${s.remote.host ?? 'Unknown'} ${addressLiteral(s.remote.ip)}`
    const sender = txn.mailFrom as Address
    const path = utf8 && !sender.isNull() ? `<${displayAddress(sender.address)}>` : sender.format()
    // RFC 5321 §4.4 has no envelope-from clause: the sender goes in a comment, its parentheses and backslashes quoted
    const from = path.replace(/[()\\]/g, '\\$&')
    return `from ${s.state.hello.host} (${remote})\r\n\tby ${s.local.host} (Haraka) with ${proto} id ${txn.id}\r\n\t(envelope-from ${from})${tls};\r\n\t${rfc5322Now()}`
  }

  /** SH35 on listeners with `sender_check`, for authenticated sessions; null: go on. */
  async #checkSender(check: (s: Submitter, signal: AbortSignal) => Promise<Reply | null>): Promise<Reply | null> {
    const auth = this.session.auth
    if (!this.#rt.settings.senderCheck || auth === null) return null
    const signal = this.#conn.signal
    try {
      this.#submitter ??= submitter(this.#rt.services, auth, signal)
      const refused = await check(await this.#submitter, signal)
      if (refused !== null) this.#log.notice(`sender check user=${auth.username}: ${refused.lines.join(' ')}`)
      return refused
    } catch (err) {
      this.#submitter = null
      this.#log.error(`sender check failed: ${(err as Error).message}`, err as Error)
      return r(451, '4.7.1', 'Sender check unavailable, try again later')
    }
  }

  async #rset(): Promise<void> {
    await this.#rt.kernel.lifecycle('rset', this.session)
    await this.#resetTransaction()
    this.#submit(r(250, '2.0.0', 'OK'))
  }

  async #quit(): Promise<void> {
    await this.#rt.kernel.lifecycle('quit', this.session)
    this.#submit(r(221, '2.0.0', `${this.session.local.host} ${this.#rt.settings.closeText}`), 'close')
  }

  // --- STARTTLS, AUTH, XCLIENT

  #tlsUp(tls: TlsInfo): MaybePromise<void> {
    const s = this.session
    s.tls = tls
    s.state.tls = tlsView(tls, true)
    s.results.add('tls', s.state.tls)
    s.state.hello = { verb: null, host: null }
    return this.#resetTransaction()
  }

  #saslContext() {
    const s = this.session
    return {
      protocol: 'smtp' as const,
      remoteIp: s.remote.ip,
      tls: s.tls,
      service: 'smtp',
      host: s.local.host,
      sessionId: s.id,
    }
  }

  /** The v3 auth plugin checks credentials with this session's compat Connection. */
  #legacyAuth(): SaslService | null {
    const plugin = this.#rt.legacyAuth
    if (plugin === null) return null
    this.#legacySasl ??= legacyAuthSasl(
      plugin,
      this.session.connection,
      this.#log,
      this.#rt.services.find(authPolicyRef),
    )
    return this.#legacySasl
  }

  /** What v3's auth_base wrote as `plugin.name` into the `auth` and `relay` results. */
  #authPlugin(): string {
    return this.#rt.sasl === null ? (this.#rt.legacyAuth?.name ?? NATIVE_AUTH) : NATIVE_AUTH
  }

  async #auth(mechanism: string, initial: string | null): Promise<void> {
    const sasl = this.#rt.sasl ?? this.#legacyAuth()
    const exchange = sasl?.start(mechanism.toUpperCase(), this.#saslContext()) ?? null
    if (exchange === null) return this.#submit(r(504, '5.5.4', 'Unrecognized authentication type'))
    // an exchange the engine ended at its server-final 334 (a refused line) must not complete through this one
    this.#saslDone = null
    this.#sasl = exchange
    this.#authMechanism = mechanism.toUpperCase()
    this.#authResponses = []
    const data = initial === null ? null : initial === '=' ? new Uint8Array(0) : Buffer.from(initial, 'base64')
    await this.#saslStep(data)
  }

  async #authStep(response: string): Promise<void> {
    const done = this.#saslDone
    if (done !== null) {
      this.#saslDone = null
      if (response === '') return this.#authenticated(done)
      return this.#submit(r(501, '5.0.0', 'Authentication aborted'))
    }
    const sasl = this.#sasl as SaslExchange
    if (response === '*') {
      sasl.abort()
      this.#sasl = null
      return this.#submit(r(501, '5.0.0', 'Authentication aborted'))
    }
    await this.#saslStep(Buffer.from(response, 'base64'))
  }

  async #saslStep(data: Uint8Array | null): Promise<void> {
    const exchange = this.#sasl as SaslExchange
    if (data !== null && data.length > 0) this.#authResponses.push(data)
    let step: Awaited<ReturnType<SaslExchange['step']>>
    try {
      step = await exchange.step(data, this.#conn.signal)
    } catch (err) {
      this.#sasl = null
      this.#log.error(`AUTH ${this.#authMechanism} failed: ${(err as Error).message}`)
      return this.#submit(r(454, '4.7.0', 'Temporary authentication failure'))
    }
    if (step.type === 'challenge') return this.#submit(r(334, undefined, b64(step.data)))
    this.#sasl = null
    if (step.type === 'failure') {
      this.#log.notice(`AUTH ${this.#authMechanism} failed: ${step.reason}`)
      if (WRONG_LOGIN.has(step.reason))
        this.session.results.add('auth', { fail: `${this.#authPlugin()}/${this.#authMechanism}` })
      if (step.reason === 'temporary') return this.#submit(r(454, '4.7.0', 'Temporary authentication failure'))
      return this.#submit(r(535, '5.7.8', 'Authentication failed'))
    }
    if (step.data !== undefined && step.data.length > 0) {
      // RFC 4954 §4: additional data with success goes in a 334; the client answers with an empty line
      this.#saslDone = step.identity
      return this.#submit(r(334, undefined, b64(step.data)))
    }
    await this.#authenticated(step.identity)
  }

  async #authenticated(identity: AuthIdentity): Promise<void> {
    const s = this.session
    const out = await this.#rt.kernel.decide('auth', s, identity)
    if (out.decision && out.decision.action !== 'accept') {
      const m = mapReply('helo', out.decision)
      this.#record('auth', out.decision, out.decidedBy, m.reply)
      return this.#submit(m.reply as Reply, m.close ? 'close' : undefined)
    }
    s.auth = identity
    this.#submitter = null
    s.credentials = credentialProbe(identity.username, this.#authMechanism, this.#authResponses)
    this.#authResponses = []
    s.setRelaying(true)
    s.results.add('relay', { pass: this.#authPlugin() })
    s.results.add('auth', { pass: this.#authPlugin(), method: identity.mechanism, user: identity.username })
    s.notes.legacy.auth_user = identity.username
    s.notes.legacy.auth_method = identity.mechanism
    this.#log.notice(`AUTH ${identity.mechanism} user=${identity.username} succeeded`)
    this.#submit(r(235, '2.7.0', 'Authentication successful'))
  }

  /** Postfix XCLIENT (XCLIENT_README): a trusted proxy replaces what we know about the client, then a new greeting. */
  async #xclient(rest: string): Promise<void> {
    const s = this.session
    const allowed = this.#rt.settings.xclient
    if (allowed === null || !inAddressList(allowed, s.remote.ip)) {
      return this.#unrecognized('XCLIENT', rest)
    }
    const parsed = parseXclient(rest)
    if ('error' in parsed) return this.#submit(r(501, '5.5.4', `XCLIENT ${parsed.error}`))
    const a = parsed.attributes
    await this.#resetTransaction()
    // what the proxy's own session earned (a relay ACL, its AUTH) is not the client's
    s.setRelaying(false)
    s.auth = null
    s.credentials = null
    this.#submitter = null
    delete s.notes.legacy.auth_user
    delete s.notes.legacy.auth_method
    if (a.addr !== undefined) {
      s.state.proxy = { allowed: true, ip: s.remote.ip, type: 'xclient', timer: null }
      s.remote.ip = a.addr
      s.remote.host = null
      s.remote.info = null
      // the proxy's loopback/private flags must not carry over to the client it speaks for;
      // locality across hops is sticky-false (v3 #3652)
      const client = remoteState(a.addr, s.remote.port)
      s.remote.is_local = client.is_local
      s.remote.is_private = client.is_private
      s.remote.every_hop_local = s.remote.every_hop_local && client.is_local
    }
    if (a.port !== undefined) s.remote.port = a.port
    if (a.name !== undefined) s.remote.host = a.name
    if (a.helo !== undefined) s.state.hello = { verb: a.proto === 'SMTP' ? 'HELO' : 'EHLO', host: a.helo }
    if (a.login !== undefined) s.notes.legacy.auth_user = a.login
    this.#log.info(
      `XCLIENT applied: ${Object.entries(a)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')}`,
    )
    // v3 xclient: the client's own rDNS (unless NAME gave it) and connect checks, as for a new connection
    const greet = await this.#greet(a.addr !== undefined && a.name === undefined)
    if (greet.reply.code === 220) return this.#submit(greet.reply)
    if (greet.reply.code !== 421 && !greet.close) this.#loop = greet.reply
    this.#submit(greet.reply, greet.close ? 'close' : undefined)
  }
}
