import type { DecidedBy, EnhancedStatus } from './decision.ts'
import type { OnError } from './error-policy.ts'
import type { ChangeLogEntry } from './changes.ts'
import type { PluginName, TransactionId } from './ids.ts'
import type { Findings } from './plugin.ts'

/**
 * Out-of-process plugins (00 §9.4, decided 4C). The message schema is draft-degennaro-mta-hooks-02 exactly: the MTA
 * registers with a scanner, sends hook requests, and the scanner answers with a JSON Patch (RFC 6902) against the
 * request. Haraka additions travel only in the draft's extension data (`ext`, §5.8) under `HARAKA_EXT`.
 * Transports: HTTP as the draft specifies (§5.1, §7), and NDJSON over a unix socket carrying the same objects.
 * Section numbers below are the draft's.
 */

/** §1.3 */
export type UTCDate = string
/** §1.3: base64 in JSON, a byte string in CBOR. */
export type Bytes = string | Uint8Array

/**
 * §2.3, §11.3.1. Haraka hook each stage runs beside: connect → `connect`; ehlo → `helo`/`ehlo` (also after STARTTLS);
 * mail → `mail`; rcpt → `rcpt`; data → `data_post`; route → `route`; transmit → before each outbound SMTP transaction
 * (the DKIM2 point); delivery → after a job's attempts (`delivered`/`deferred`/`bounce`); dsn → before a bounce or
 * delay DSN is sent.
 */
export type MtaHooksInboundStage = 'connect' | 'ehlo' | 'mail' | 'rcpt' | 'data'
export type MtaHooksOutboundStage = 'route' | 'transmit' | 'delivery' | 'dsn'
export type MtaHooksStage = MtaHooksInboundStage | MtaHooksOutboundStage

/** §6.4, §11.3.2. Inbound stages only; outbound outcomes are recipient statuses (§6.5). */
export type MtaHooksAction = 'accept' | 'quarantine' | 'reject' | 'discard' | 'disconnect'

/** §6.3 / §11.3.2 rank, higher is stricter. Without `relax`, a patch may not lower it. */
export const MTA_HOOKS_ACTION_RANK: Readonly<Record<MtaHooksAction, 0 | 1 | 2>> = {
  accept: 0,
  quarantine: 1,
  reject: 2,
  discard: 2,
  disconnect: 2,
}
/** §6.4: a terminal action ends the chain for the stage. */
export const MTA_HOOKS_TERMINAL_ACTIONS: ReadonlySet<MtaHooksAction> = new Set<MtaHooksAction>([
  'reject',
  'discard',
  'disconnect',
])

/** §5.1, §11.2 */
export const MTA_HOOKS_HEADERS = {
  registration: 'MTA-Hooks-Registration',
  requestId: 'MTA-Hooks-Request-Id',
  context: 'MTA-Hooks-Context',
} as const

/** §3, §11.1 */
export const MTA_HOOKS_WELL_KNOWN = '/.well-known/mta-hooks'

export type MtaHooksSerialization = 'application/json' | 'application/cbor'

/** §5.9 */
export interface SmtpResponse {
  readonly code: number
  readonly enhancedCode?: EnhancedStatus | null
  readonly message: string
  /** Capped by the grant's `max`, below the RFC 5321 §4.5.3.2 client timeouts. */
  readonly delayMs?: number | null
}

/** §4.1.2 */
export interface Grant {
  readonly path: string
  readonly values?: readonly string[] | null
  readonly max?: number | null
  /** Default false: ordered properties (§6.3) may only move in the strict direction. */
  readonly relax?: boolean
}

/** §4.1.1: RFC 8620 FilterOperator with the RFC 8621 Email conditions that need no mailbox or thread state. */
export interface MtaHooksFilterOperator {
  readonly operator: 'AND' | 'OR' | 'NOT'
  readonly conditions: readonly (MtaHooksFilterOperator | MtaHooksFilterCondition)[]
}

export interface MtaHooksFilterCondition {
  readonly text?: string
  readonly from?: string
  readonly to?: string
  readonly cc?: string
  readonly bcc?: string
  readonly subject?: string
  readonly body?: string
  readonly header?: readonly [name: string, value?: string]
  readonly minSize?: number
  readonly maxSize?: number
  readonly hasAttachment?: boolean
  /** Added by §4.1.1; `*` wildcards allowed in the string conditions. */
  readonly envelopeFrom?: string
  readonly envelopeTo?: string
  readonly clientIp?: string
  readonly serverPort?: number
  readonly tls?: boolean
  readonly authenticated?: boolean
  readonly authLogin?: string
}

/** §4.1. The first subscription listing a stage whose filter matches applies. */
export interface Subscription {
  readonly stages: readonly MtaHooksStage[]
  readonly filter?: MtaHooksFilterOperator | MtaHooksFilterCondition | null
  /** Property paths sent; a path includes everything below it. */
  readonly properties: readonly string[]
  readonly grants: readonly Grant[]
  /** §7.3. Same values as Haraka's on_error; the draft's default is `continue`. */
  readonly onFailure?: OnError
}

/** §3 */
export interface DiscoveryDocument {
  readonly version: string
  readonly registration: string
  readonly serialization: readonly MtaHooksSerialization[]
  readonly stages: readonly MtaHooksStage[]
  readonly properties: readonly string[]
  readonly grants: readonly Grant[]
  readonly maxMessageSize?: number | null
  readonly timeoutMs?: number | null
}

/** §4.1 */
export interface RegistrationRequest {
  readonly name: string
  /** §2.4: operator-assigned, unique within the MTA, ≤ 64 chars; `mta` is reserved. */
  readonly label: string
  readonly softwareVersion?: string | null
  readonly timeoutMs: number
  readonly expiresAt?: UTCDate | null
  readonly serialization: MtaHooksSerialization
  readonly subscriptions: readonly Subscription[]
}

/** §4.2. The scanner may narrow properties and grants, never widen them; the MTA honours only what is confirmed. */
export interface Registration {
  readonly id: string
  readonly expiresAt: UTCDate | null
  readonly hookEndpoint: string
  readonly serialization: MtaHooksSerialization
  readonly subscriptions: readonly Subscription[]
}

/** §5.3 */
export interface MtaHooksProxyInfo {
  readonly protocol: 'proxy-v1' | 'proxy-v2' | 'xclient' | 'xforward'
  readonly ip: string
  readonly port: number
  readonly overridden: readonly string[]
}

export interface ClientInfo {
  readonly ip: string
  readonly port: number
  readonly ptr?: string | null
  readonly ehlo?: string | null
  readonly asn?: number | null
  readonly country?: string | null
  readonly activeConnections?: number | null
  readonly proxy?: MtaHooksProxyInfo | null
}

export interface ServerInfoObject {
  readonly name: string
  readonly ip: string
  readonly port: number
}

export type CertificateVerification =
  | 'pass'
  | 'none'
  | 'certificate-expired'
  | 'certificate-not-trusted'
  | 'certificate-host-mismatch'
  | 'validation-failure'

export interface Certificate {
  /** DER, end-entity first. */
  readonly chain: readonly Bytes[]
  readonly verification: CertificateVerification
}

export interface MtaHooksTlsInfo {
  readonly version?: 'TLSv1.2' | 'TLSv1.3' | null
  readonly cipher?: string | null
  readonly peerCertificate?: Certificate | null
  /** Outbound only: RFC 8460 policy-type. */
  readonly policy?: string | null
  /** Outbound only: RFC 8460 result-type. */
  readonly failure?: string | null
}

export interface SmtpAuth {
  readonly login: string
  readonly method?: string | null
}

/** §11.3.3 initial registry. */
export type SessionCounterName =
  | 'commands'
  | 'errors'
  | 'invalidCommands'
  | 'rsets'
  | 'transactions'
  | 'messagesAccepted'
  | 'messagesRejected'
  | 'pregreetBytes'
  | 'pipeliningViolations'
  | 'bareLineEnds'
  | 'firstCommandDelayMs'

export interface MtaHooksSession {
  /** Haraka sends its SessionId (the v3 connection uuid). */
  readonly id: string
  readonly startedAt: UTCDate
  readonly client?: ClientInfo | null
  readonly server?: ServerInfoObject | null
  readonly tls?: MtaHooksTlsInfo | null
  readonly auth?: SmtpAuth | null
  readonly counters?: Readonly<Partial<Record<SessionCounterName, number>>>
}

/** §5.4 */
export interface MtaHooksAddress {
  /** Null for the null reverse-path. */
  readonly address: string | null
  /** Upper-case keys; xtext values decoded; null for a parameter without a value. */
  readonly parameters: Readonly<Record<string, string | null>>
}

export type MtaHooksRecipientStatus = 'pending' | 'accepted' | 'deferred' | 'failed' | 'delivered' | 'discarded'

/** §6.6. Null properties take the named route's, or the MTA default. Credentials never appear here. */
export interface MtaHooksRoute {
  readonly name?: string | null
  readonly nextHop?: string | null
  readonly port?: number | null
  readonly mxLookup?: boolean | null
  readonly sourceIp?: string | null
  /** Ordered (§6.3): none < opportunistic < required < verified. */
  readonly tls?: 'none' | 'opportunistic' | 'required' | 'verified' | null
}

export interface RemoteHost {
  readonly host: string
  readonly ip: string
  readonly port: number
}

export interface Attempt {
  readonly at: UTCDate
  readonly remote?: RemoteHost | null
  readonly sourceIp?: string | null
  readonly tls?: MtaHooksTlsInfo | null
}

export interface MtaHooksRecipient extends MtaHooksAddress {
  readonly address: string
  readonly status: MtaHooksRecipientStatus
  readonly response?: SmtpResponse | null
  readonly decidedBy: string
  /** Inbound only. */
  readonly expansion?: readonly string[] | null
  /** Outbound only from here. */
  readonly originalRecipient?: string | null
  readonly attempts?: number
  readonly nextAttemptAt?: UTCDate | null
  readonly nextDsnAt?: UTCDate | null
  readonly route?: MtaHooksRoute
  readonly lastAttempt?: Attempt | null
}

export interface MtaHooksEnvelope {
  readonly from: MtaHooksAddress
  readonly to: readonly MtaHooksRecipient[]
}

/** §5.5: an RFC 8621 EmailBodyPart with `blob` (decoded content) in place of `blobId`. */
export interface MtaHooksBodyPart {
  readonly partId?: string | null
  readonly blob?: Bytes | null
  readonly size: number
  readonly headers: readonly { readonly name: string; readonly value: string }[]
  readonly name?: string | null
  readonly type: string
  readonly charset?: string | null
  readonly disposition?: string | null
  readonly cid?: string | null
  readonly language?: readonly string[] | null
  readonly location?: string | null
  readonly subParts?: readonly MtaHooksBodyPart[] | null
}

export interface EmailAddressObject {
  readonly name: string | null
  readonly email: string
}

/**
 * §5.5: the RFC 8621 Email without metadata other than `size`. Only `headers`, `bodyValues` and `bodyStructure` are
 * writable; the convenience properties derived from headers are read-only.
 */
export interface MtaHooksEmail {
  readonly size: number
  /** Values keep the leading space, as RFC 8621 raw form. */
  readonly headers: readonly { readonly name: string; readonly value: string }[]
  readonly messageId?: readonly string[] | null
  readonly inReplyTo?: readonly string[] | null
  readonly references?: readonly string[] | null
  readonly sender?: readonly EmailAddressObject[] | null
  readonly from?: readonly EmailAddressObject[] | null
  readonly to?: readonly EmailAddressObject[] | null
  readonly cc?: readonly EmailAddressObject[] | null
  readonly bcc?: readonly EmailAddressObject[] | null
  readonly replyTo?: readonly EmailAddressObject[] | null
  readonly subject?: string | null
  readonly sentAt?: string | null
  readonly bodyStructure?: MtaHooksBodyPart
  readonly bodyValues?: Readonly<
    Record<string, { readonly value: string; readonly isEncodingProblem: boolean; readonly isTruncated: boolean }>
  >
  readonly textBody?: readonly MtaHooksBodyPart[]
  readonly htmlBody?: readonly MtaHooksBodyPart[]
  readonly attachments?: readonly MtaHooksBodyPart[]
  readonly hasAttachment?: boolean
  readonly preview?: string
}

/** §5.6: RFC 8601 result values, null when not evaluated. */
export interface SenderAuth {
  readonly iprev?: string | null
  readonly spfHelo?: string | null
  readonly spfMailFrom?: string | null
  readonly dkim?: string | null
  readonly dkim2?: string | null
  readonly dmarc?: string | null
}

/** §5.7. Haraka sends its QueueId; at inbound `data` it is the transaction's queue id once assigned. */
export interface MtaHooksQueue {
  readonly id: string
  readonly expiresAt?: UTCDate | null
}

/** §5.8: Haraka's extension-data namespace, the reverse of harakamail.com. */
export const HARAKA_EXT = 'com.harakamail'

/**
 * What Haraka writes under `ext["com.harakamail"]`. Scanners receive it only when a subscription lists the path and
 * may write it only under a grant (§5.8). Ids the draft already carries are not repeated: `session.id` is the
 * SessionId, `queue.id` the QueueId, `traceId` the TraceId.
 */
export interface HarakaExtension {
  readonly txnId?: TransactionId
  /** Session/transaction relaying flag (01 §10 C3); the draft has no property for it. */
  readonly relaying?: boolean
  /** Findings so far for this transaction, keyed by check name. Scanners write their own under their plugin name. */
  readonly findings?: Readonly<Record<string, Findings>>
  readonly changes?: readonly ChangeLogEntry[]
  readonly decisions?: readonly DecidedBy[]
}

/**
 * §5.2. `stage`, `timestamp`, `timeoutMs` always; `action`, `decidedBy`, `response` always at inbound stages; the rest
 * when the subscription's properties cover them and the stage has them. The state a patch applies to (§6.1) has every
 * property present, null where it has no value.
 */
export interface HookRequest {
  readonly stage: MtaHooksStage
  readonly action?: MtaHooksAction
  /** Registration label that last changed the action, or `mta`. */
  readonly decidedBy?: string
  readonly response?: SmtpResponse
  readonly timestamp: UTCDate
  readonly timeoutMs: number
  /** Settable once, by a granted scanner, while null. */
  readonly traceId?: string | null
  readonly session?: MtaHooksSession | null
  /** `ehlo` stage only; withhold-only regardless of grants (§5.10). */
  readonly capabilities?: Readonly<Record<string, string | null>>
  readonly envelope?: MtaHooksEnvelope
  readonly message?: MtaHooksEmail
  readonly rawMessage?: Bytes
  readonly senderAuth?: SenderAuth
  readonly queue?: MtaHooksQueue
  readonly ext?: Readonly<Record<string, Readonly<Record<string, unknown>>>> & {
    readonly [HARAKA_EXT]?: HarakaExtension
  }
}

/** RFC 6902 operation. */
export type JsonPatchOperation =
  | { readonly op: 'add' | 'replace' | 'test'; readonly path: string; readonly value: unknown }
  | { readonly op: 'remove'; readonly path: string }
  | { readonly op: 'move' | 'copy'; readonly from: string; readonly path: string }

/**
 * §6.1: 200 with a patch (`application/json-patch+json`, or `application/cbor`), or 204 / an empty patch for no change.
 * §6.2: the MTA applies it to a copy, then validates by comparing states: every changed location needs a grant
 * (most specific wins), `values`/`max` hold, `stage`/`timestamp`/`timeoutMs`/`decidedBy`/a set `traceId` are
 * unchanged, ordering holds unless relaxed, and the result is well formed. An invalid patch is discarded whole and
 * counts as a scanner failure (§7.3).
 */
export type HookResponse = readonly JsonPatchOperation[]

/** Appendix A, §11.3.4 */
export type MtaHooksErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_FILTER'
  | 'MISSING_REQUEST_ID'
  | 'AUTHENTICATION_REQUIRED'
  | 'INVALID_CREDENTIALS'
  | 'REGISTRATION_DENIED'
  | 'REGISTRATION_MISMATCH'
  | 'REGISTRATION_NOT_FOUND'
  | 'REGISTRATION_LIMIT_REACHED'
  | 'REQUEST_TOO_LARGE'
  | 'UNSUPPORTED_SERIALIZATION'
  | 'UNSUPPORTED_STAGE'
  | 'UNSUPPORTED_PROPERTY'
  | 'UNSUPPORTED_FILTER'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR'
  | 'UNAVAILABLE'

/** Appendix A: RFC 9457 problem details, always `application/problem+json`. */
export interface MtaHooksProblem {
  readonly type: string
  readonly status: number
  readonly title: string
  readonly code: MtaHooksErrorCode
  readonly detail?: string
}

/**
 * How Haraka reaches a scanner.
 * - `http`: the draft's transport (§7): TLS ≥ 1.2, certificate validated, no redirects, bearer token or client cert.
 *   Discovery (§3) is optional; otherwise the registration URL is configured.
 * - `unix`: Haraka's second transport for local processes. NDJSON: one `NdjsonRequest` line per hook request, one
 *   `NdjsonReply` line back, carrying exactly the draft's objects; registration and deregistration are lines too.
 * - `spawn`: core starts the scanner with Node `--permission` flags and talks `unix` NDJSON over a socket it creates.
 */
export type ExternalTransport =
  | {
      readonly type: 'http'
      readonly discovery?: string
      readonly registration?: string
      readonly auth:
        | { readonly type: 'bearer'; readonly token: string }
        | { readonly type: 'client-cert'; readonly cert: string; readonly key: string }
      /** Allow `registration`/`hookEndpoint` on another origin (§4.2). */
      readonly allowOrigins?: readonly string[]
      readonly ca?: readonly string[]
    }
  | { readonly type: 'unix'; readonly path: string }
  | {
      readonly type: 'spawn'
      readonly command: readonly string[]
      readonly allow?: {
        readonly net?: readonly string[]
        readonly fsRead?: readonly string[]
        readonly fsWrite?: readonly string[]
      }
      readonly restart: 'never' | 'on-failure' | 'always'
    }

/** One NDJSON line from Haraka. The fields mirror the §5.1 HTTP header fields and the §4 registration calls. */
export type NdjsonRequest =
  | { readonly type: 'register'; readonly id: string; readonly registration: RegistrationRequest }
  | { readonly type: 'deregister'; readonly id: string; readonly registration: string }
  | {
      readonly type: 'hook'
      readonly id: string
      readonly registration: string
      readonly requestId: string
      readonly context?: string
      readonly request: HookRequest
    }

/** One NDJSON line from the scanner, answering the request with the same `id`. `status` is the HTTP status it stands for. */
export type NdjsonReply =
  | { readonly id: string; readonly status: 201; readonly registration: Registration }
  | { readonly id: string; readonly status: 200; readonly patch: HookResponse }
  | { readonly id: string; readonly status: 204 }
  | { readonly id: string; readonly status: number; readonly problem: MtaHooksProblem }

/**
 * `[mtahooks.<label>]` in external.ini: the MTA side of one registration. Haraka builds the RegistrationRequest from
 * it (§4.1), keeps the confirmed Registration, re-registers before `expiresAt` and on 404 REGISTRATION_NOT_FOUND
 * (§4.4), and deregisters on shutdown.
 */
export interface ExternalPluginSpec {
  readonly label: string
  readonly transport: ExternalTransport
  readonly serialization: MtaHooksSerialization
  readonly timeoutMs: number
  readonly subscriptions: readonly Subscription[]
  /** Order of this scanner in each stage's chain (§2.4); config/plugins position by default. */
  readonly position?: number
}

/** The milter client's MTA-side stages; milter has no outbound stages. */
export type MilterStage = MtaHooksInboundStage

/** `[milter.<name>]`: Haraka is the MTA side of the milter protocol (v6). */
export interface MilterSpec {
  readonly name: string
  /** `inet:host:port` or `unix:/path`, the Postfix/Sendmail notation. */
  readonly socket: string
  readonly stages: readonly MilterStage[]
  readonly timeout_ms: number
  readonly on_error: OnError
}

/** `[policy.<name>]`: Postfix policy delegation protocol client (attribute=value lines). */
export interface PolicyDelegationSpec {
  readonly name: string
  readonly socket: string
  readonly stage: 'rcpt' | 'data' | 'mail'
  readonly timeout_ms: number
  readonly on_error: OnError
}

/** What an external decision becomes in decidedBy; for MTA Hooks `name` is the registration label. */
export type ExternalDecidedBy = DecidedBy & {
  readonly external: {
    readonly kind: 'mtahooks' | 'milter' | 'policy'
    readonly name: string
    readonly plugin: PluginName
  }
}
