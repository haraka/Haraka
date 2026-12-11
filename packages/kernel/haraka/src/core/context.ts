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

export type Protocol = 'smtp' | 'lmtp' | 'imap' | 'pop3' | 'managesieve' | 'http'

export interface ListenerInfo {
  readonly name: ListenerName
  readonly protocol: Protocol
  readonly host: string
  readonly port: number
  /** RFC 8314 implicit TLS (465, 993, 995). */
  readonly implicitTls: boolean
}

export interface RemoteInfo {
  /** After PROXY, the original client; the proxy itself is in `Session.proxy`. */
  readonly ip: string
  readonly port: number
  /** Verified reverse-DNS name once `lookup_rdns` has run; null before or when none. */
  readonly host: string | null
  readonly isPrivate: boolean
  readonly isLocal: boolean
  /** True only when the socket peer and every PROXY/XCLIENT hop were local (v3 #3652). */
  readonly everyHopLocal?: boolean
}

export interface LocalInfo {
  readonly ip: string
  readonly port: number
  /** This server's name (`me`). */
  readonly host: string
}

export interface ProxyInfo {
  readonly version: 1 | 2
  readonly proxyIp: string
  readonly proxyPort: number
  /** PROXY v2 TLVs by type number (e.g. 0x20 SSL, 0x05 unique id). */
  readonly tlvs: ReadonlyMap<number, Uint8Array>
}

export interface TlsInfo {
  readonly version: string
  readonly cipher: string
  /** Key-exchange group, e.g. `X25519MLKEM768` (post-quantum hybrid). Node reports it on client sockets only. */
  readonly group: string | null
  readonly sni: string | null
  readonly alpn: string | null
  /** Client certificate verified against the configured CAs. */
  readonly verified: boolean
  readonly verifyError: string | null
  readonly peer: { readonly subject: string; readonly fingerprint256: string } | null
  /** The certificates the peer sent (DER), leaf first: DANE matches TLSA records against them (RFC 7672). */
  readonly peerChain?: readonly Uint8Array[]
  /** RFC 9266 tls-exporter channel binding, for SCRAM-*-PLUS. */
  exportChannelBinding(): Uint8Array
}

/** Who a session authenticated as. Shared by SMTP AUTH, IMAP, POP3, ManageSieve, JMAP and DAV (`haraka-suite/auth`). */
export interface AuthIdentity {
  readonly principal: PrincipalId
  readonly account: AccountId | null
  /** The authentication identity the client sent (authcid). */
  readonly username: string
  /** Authorization identity when it differs (SASL authzid, admin impersonation). */
  readonly authzid: string | null
  readonly mechanism: string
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

/** SMTP/LMTP session state. Native plugins read it; writes go through the listed setters so the change log sees them. */
export interface Session {
  readonly id: SessionId
  readonly protocol: 'smtp' | 'lmtp'
  readonly listener: ListenerInfo
  readonly remote: RemoteInfo
  readonly local: LocalInfo
  readonly proxy: ProxyInfo | null
  readonly tls: TlsInfo | null
  readonly hello: { readonly verb: 'HELO' | 'EHLO' | 'LHLO'; readonly host: string } | null
  readonly auth: AuthIdentity | null
  /** Set after a PLAIN or LOGIN login: checks for leaked credentials without exposing the password. */
  readonly credentials?: CredentialProbe | null
  /** Transaction-scoped while a transaction exists, as in v3 (01 §10 C3). */
  readonly relaying: boolean
  setRelaying(value: boolean): void
  readonly tenant: TenantId | null
  readonly traceId: TraceId
  readonly notes: Notes
  readonly results: ResultStore
  readonly transaction: Transaction | null
  readonly transactionCount: number
  /** The EHLO keywords after the `capabilities` transform. */
  readonly capabilities: readonly string[]
  readonly errors: number
  readonly decisions: readonly RecordedDecision[]
  readonly startedAt: number
  readonly scope: ResolvedScope
}

/** `B` is the body type: `@haraka/message-index` widens it with `mime()`, and `haraka` composes the two. */
export interface Transaction<B extends MessageBody = MessageBody> {
  readonly id: TransactionId
  readonly session: SessionId
  /** Null before MAIL completes. The null sender is an Address with `isNull()`. */
  readonly mailFrom: Address | null
  readonly mailParams: EsmtpParams
  /** Live list. During `rcpt`, the candidate is the last element and has status `pending`. */
  readonly rcpts: readonly Recipient[]
  readonly envelope: EnvelopeEditor
  readonly headers: HeaderEditor
  /** Null before DATA. */
  readonly body: B | null
  readonly notes: Notes
  readonly results: ResultStore
  readonly changes: ChangeLog
  readonly decisions: readonly RecordedDecision[]
  readonly relaying: boolean
  readonly tenant: TenantId | null
  readonly traceId: TraceId
  readonly scope: ResolvedScope
  readonly startedAt: number
}

/** What every hook context has. */
export interface BaseCtx<C> {
  /** Bound to the session/transaction/delivery ids and to `origin` = the plugin. */
  readonly log: Logger
  /** Fires on the phase deadline, client disconnect, drain or shutdown; reason is an AbortError. */
  readonly signal: AbortSignal
  /** The plugin's config snapshot for this binding. A reload swaps it between phases, never during one. */
  readonly config: Readonly<C>
  readonly services: Services
  readonly plugin: { readonly name: PluginName; readonly binding: PluginBinding }
}

export interface ServerInfo {
  readonly name: string
  readonly notes: Notes
  readonly listeners: readonly ListenerInfo[]
  /** `worker:<n>`, or `worker:0` when single-process. */
  readonly worker: number
}

export interface ServerCtx<C> extends BaseCtx<C> {
  readonly server: ServerInfo
}

export interface SessionCtx<C> extends BaseCtx<C> {
  readonly session: Session
  /** `session.remote`; the field every check reads first. */
  readonly remote: RemoteInfo
  /** The DNS service with `signal` applied by default. */
  readonly dns: DnsResolver
  /** Bound to the transaction's results when one exists, else the session's. */
  readonly results: PluginResults
}

export interface TransactionCtx<C, B extends MessageBody = MessageBody> extends SessionCtx<C> {
  readonly txn: Transaction<B>
  /** `txn.headers`. */
  readonly headers: HeaderEditor
}
