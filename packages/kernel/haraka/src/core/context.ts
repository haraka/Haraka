import type { TlsInfo } from '@haraka/smtp/protocol'
import type { ChangeLog } from './changes.ts'
import type { RecordedDecision } from './decision.ts'
import type { Address, EnvelopeEditor, EsmtpParams, Recipient } from './envelope.ts'
import type {
  AccountId,
  DomainName,
  ListenerName,
  PluginName,
  PrincipalId,
  SessionId,
  TenantId,
  TraceId,
  TransactionId,
} from './ids.ts'
import type { Logger } from './log.ts'
import type { HeaderEditor, MessageBody } from './message.ts'
import type { PluginBinding, ResolvedScope } from './scope.ts'
import type { DnsResolver, Services } from './services.ts'
import type { Notes, PluginResults, ResultStore } from './state.ts'

export type { TlsInfo } from '@haraka/smtp/protocol'

/** A protocol a listener can serve. */
export type Protocol = 'smtp' | 'lmtp' | 'imap' | 'pop3' | 'managesieve' | 'http'

/** The listening socket a session or server runs on. */
export interface ListenerInfo {
  /** The listener name from the config. */
  readonly name: ListenerName
  /** The protocol the listener serves. */
  readonly protocol: Protocol
  /** The address the listener is bound to. */
  readonly host: string
  /**
   * The port the listener is bound to.
   * @v3 connection.local.port
   */
  readonly port: number
  /** RFC 8314 implicit TLS (465, 993, 995). */
  readonly implicitTls: boolean
}

/**
 * The client at the other end of the connection.
 * @v3 connection.remote
 */
export interface RemoteInfo {
  /**
   * The client address; after PROXY, the original client, and the proxy itself is in `Session.proxy`.
   * @v3 connection.remote.ip
   */
  readonly ip: string
  /**
   * The client port.
   * @v3 connection.remote.port
   */
  readonly port: number
  /**
   * The verified reverse-DNS name once `lookup_rdns` has run; null before that, or when there is none.
   * @v3 connection.remote.host
   */
  readonly host: string | null
  /**
   * True for a loopback, RFC 1918, link-local or unique-local address.
   * @v3 connection.remote.is_private
   */
  readonly isPrivate: boolean
  /**
   * True for a loopback or unspecified address.
   * @v3 connection.remote.is_local
   */
  readonly isLocal: boolean
  /**
   * True only when the socket peer and every PROXY/XCLIENT hop were local (v3 #3652).
   * @v3 connection.remote.every_hop_local
   */
  readonly everyHopLocal?: boolean
}

/**
 * This end of the connection.
 * @v3 connection.local
 */
export interface LocalInfo {
  /**
   * The address the client connected to.
   * @v3 connection.local.ip
   */
  readonly ip: string
  /**
   * The port the client connected to.
   * @v3 connection.local.port
   */
  readonly port: number
  /**
   * This server's name (`me`).
   * @v3 connection.local.host
   */
  readonly host: string
}

/**
 * The PROXY protocol hop in front of this server.
 * @v3 connection.proxy
 */
export interface ProxyInfo {
  /** The PROXY protocol version. */
  readonly version: 1 | 2
  /**
   * The proxy's address; `remote.ip` is the client behind it.
   * @v3 connection.proxy.ip
   */
  readonly proxyIp: string
  /** The proxy's port. */
  readonly proxyPort: number
  /** PROXY v2 TLVs by type number (e.g. 0x20 SSL, 0x05 unique id). */
  readonly tlvs: ReadonlyMap<number, Uint8Array>
}

/** Who a session authenticated as. Shared by SMTP AUTH, IMAP, POP3, ManageSieve, JMAP and DAV (`haraka-suite/auth`). */
export interface AuthIdentity {
  /** The authenticated principal. */
  readonly principal: PrincipalId
  readonly account: AccountId | null
  /**
   * The authentication identity the client sent (authcid).
   * @v3 connection.notes.auth_user
   */
  readonly username: string
  /** Authorization identity when it differs (SASL authzid, admin impersonation). */
  readonly authzid: string | null
  /**
   * The SASL mechanism or login method used.
   * @v3 connection.notes.auth_method
   */
  readonly mechanism: string
  /** The kind of credential that proved the identity. */
  readonly credential: 'password' | 'app-password' | 'token' | 'certificate' | 'external'
  readonly tenant: TenantId | null
  readonly domain: DomainName | null
}

/**
 * The login a session proved with a password (SMTP AUTH PLAIN/LOGIN), for checks that look for credentials in mail the
 * user sends (v3 prevent_credential_leaks). The password stays inside the session; it is never in notes or logs.
 */
export interface CredentialProbe {
  readonly user: string
  /** True when `text` holds both the login (its local part, any case) and the password. */
  appearsIn(text: string): boolean
}

/**
 * SMTP/LMTP session state; native plugins read it, and writes go through the listed setters so the change log sees
 * them.
 * @v3 connection
 */
export interface Session {
  /**
   * Unique per session.
   * @v3 connection.uuid
   */
  readonly id: SessionId
  /** `lmtp` when the listener serves LMTP, else `smtp`. */
  readonly protocol: 'smtp' | 'lmtp'
  /** The listener the client connected to. */
  readonly listener: ListenerInfo
  /**
   * The client; also `ctx.remote`.
   * @v3 connection.remote
   */
  readonly remote: RemoteInfo
  /**
   * This end of the connection.
   * @v3 connection.local
   */
  readonly local: LocalInfo
  /**
   * The PROXY protocol hop; null when the client connected directly.
   * @v3 connection.proxy
   */
  readonly proxy: ProxyInfo | null
  /**
   * The TLS session; null while the connection is in clear text, where v3 tested `tls.enabled`.
   * @v3 connection.tls
   */
  readonly tls: TlsInfo | null
  /**
   * The HELO, EHLO or LHLO the client sent; null before it and after STARTTLS, where v3 kept an object of null fields.
   * @v3 connection.hello
   */
  readonly hello: { readonly verb: 'HELO' | 'EHLO' | 'LHLO'; readonly host: string } | null
  /**
   * Who authenticated; null until AUTH succeeds, where v3 plugins kept `auth_user` in notes.
   * @v3 connection.notes.auth_user
   */
  readonly auth: AuthIdentity | null
  /** Set after a PLAIN or LOGIN login: checks for leaked credentials without exposing the password. */
  readonly credentials?: CredentialProbe | null
  /**
   * True when the client may relay; per transaction while one exists, as in v3.
   * @v3 connection.relaying
   */
  readonly relaying: boolean
  /**
   * Sets `relaying`, which v3 plugins assigned directly.
   * @v3 connection.relaying
   */
  setRelaying(value: boolean): void
  readonly tenant: TenantId | null
  /** A W3C trace-context id derived from the session id. */
  readonly traceId: TraceId
  /**
   * The session's notes, the store v3 plugins see as `connection.notes`.
   * @v3 connection.notes
   */
  readonly notes: Notes
  /**
   * The results of every plugin for the whole session; `ctx.results` is the calling plugin's and, with a transaction,
   * per message.
   * @v3 connection.results
   */
  readonly results: ResultStore
  /**
   * The open transaction; null between messages.
   * @v3 connection.transaction
   */
  readonly transaction: Transaction | null
  /**
   * The transactions started in this session.
   * @v3 connection.tran_count
   */
  readonly transactionCount: number
  /**
   * The EHLO keywords after the `capabilities` transform.
   * @v3 connection.capabilities
   */
  readonly capabilities: readonly string[]
  /**
   * The protocol errors counted so far.
   * @v3 connection.errors
   */
  readonly errors: number
  /** Every decision made in this session, with who made it. */
  readonly decisions: readonly RecordedDecision[]
  /**
   * Epoch milliseconds when the session began.
   * @v3 connection.start_time
   */
  readonly startedAt: number
  readonly scope: ResolvedScope
}

/**
 * One message in a session, from MAIL FROM until it is queued or dropped; `B` is the body type, which
 * `@haraka/message-index` widens with `mime()`.
 * @v3 connection.transaction
 */
export interface Transaction<B extends MessageBody = MessageBody> {
  /**
   * Unique per transaction.
   * @v3 transaction.uuid
   */
  readonly id: TransactionId
  /** The id of the session it belongs to. */
  readonly session: SessionId
  /**
   * The envelope sender; null before MAIL completes, and the null sender is an Address with `isNull()`.
   * @v3 transaction.mail_from
   */
  readonly mailFrom: Address | null
  /**
   * The ESMTP parameters of MAIL FROM; v3 passed them as `params[1]` of `hook_mail`.
   * @v3 params[1]
   */
  readonly mailParams: EsmtpParams
  /**
   * The recipients so far, each wrapping the Address v3 held in `rcpt_to`; during `rcpt` the candidate is the last
   * element and has status `pending`.
   * @v3 transaction.rcpt_to
   */
  readonly rcpts: readonly Recipient[]
  /**
   * Edits to the sender and recipients, which v3 made by changing `mail_from` and `rcpt_to` in place.
   * @v3 transaction.mail_from
   * @v3 transaction.rcpt_to
   */
  readonly envelope: EnvelopeEditor
  /**
   * The header block, readable and editable; `get` returns an array where v3 `header.get` returned a string.
   * @v3 transaction.header
   */
  readonly headers: HeaderEditor
  /**
   * The message once DATA starts; null before.
   * @v3 transaction.message_stream
   */
  readonly body: B | null
  /**
   * The message's notes, queued with it as JSON.
   * @v3 transaction.notes
   */
  readonly notes: Notes
  /**
   * The results of every plugin for this message.
   * @v3 transaction.results
   */
  readonly results: ResultStore
  /** Every edit plugins made to this message. */
  readonly changes: ChangeLog
  /** Every decision made for this message, with who made it. */
  readonly decisions: readonly RecordedDecision[]
  /**
   * True when this message may relay.
   * @v3 connection.relaying
   */
  readonly relaying: boolean
  readonly tenant: TenantId | null
  /** A W3C trace-context id derived from the session id. */
  readonly traceId: TraceId
  readonly scope: ResolvedScope
  /** Epoch milliseconds when the transaction began. */
  readonly startedAt: number
}

/** What every hook context has. */
export interface BaseCtx<C> {
  /**
   * The logger, bound to the session or transaction and to the calling plugin; v3 had one method per level on
   * `connection` and `plugin`.
   * @v3 connection.loginfo
   * @v3 this.loginfo
   */
  readonly log: Logger
  /**
   * Fires on the phase deadline, client disconnect, drain or shutdown; the reason is a DOMException named `AbortError`.
   */
  readonly signal: AbortSignal
  /**
   * The plugin's config snapshot for this binding; a reload swaps it between phases, never during one.
   * @v3 this.cfg
   */
  readonly config: Readonly<C>
  /**
   * Looks up the services the server provides by reference, such as DNS, key-value storage and Redis
   * (`redisServiceRef`).
   */
  readonly services: Services
  /**
   * The calling plugin's name and binding.
   * @v3 this.name
   */
  readonly plugin: { readonly name: PluginName; readonly binding: PluginBinding }
}

/**
 * The server process a hook of the `ServerContext` runs in.
 * @v3 server
 */
export interface ServerInfo {
  /** The server name. */
  readonly name: string
  /**
   * The notes shared by the whole server process.
   * @v3 server.notes
   */
  readonly notes: Notes
  /** The listeners this server serves. */
  readonly listeners: readonly ListenerInfo[]
  /** `worker:<n>`, or `worker:0` when single-process. */
  readonly worker: number
}

export interface ServerCtx<C> extends BaseCtx<C> {
  readonly server: ServerInfo
}

export interface SessionCtx<C> extends BaseCtx<C> {
  /**
   * The session; v3 called it `connection`.
   * @v3 connection
   */
  readonly session: Session
  /**
   * `session.remote`, the field every check reads first.
   * @v3 connection.remote
   */
  readonly remote: RemoteInfo
  /** The DNS resolver, cancelled with `signal` by default. */
  readonly dns: DnsResolver
  /**
   * The calling plugin's results, per message while a transaction exists and per session otherwise; v3
   * `connection.results` was per connection.
   * @v3 connection.results
   */
  readonly results: PluginResults
}

export interface TransactionCtx<C, B extends MessageBody = MessageBody> extends SessionCtx<C> {
  /**
   * The open transaction.
   * @v3 connection.transaction
   */
  readonly txn: Transaction<B>
  /**
   * `txn.headers`; `get` returns an array where v3 `transaction.header.get` returned a string.
   * @v3 transaction.header
   */
  readonly headers: HeaderEditor
}
