import type { AuthIdentity, Cancellable, HarakaError, Protocol, TlsInfo } from '@haraka/core'

export type MechanismName =
  | 'PLAIN'
  | 'LOGIN'
  | 'SCRAM-SHA-256'
  | 'SCRAM-SHA-256-PLUS'
  | 'OAUTHBEARER'
  | 'XOAUTH2'
  | 'EXTERNAL'
  | 'CRAM-MD5'
  | (string & {})

/** One step of a SASL exchange. Payloads are raw bytes; the protocol layer does base64 (SMTP/IMAP) or not (JMAP). */
export type SaslStep =
  | { readonly type: 'challenge'; readonly data: Uint8Array }
  | { readonly type: 'success'; readonly identity: AuthIdentity; readonly data?: Uint8Array }
  | { readonly type: 'failure'; readonly reason: AuthFailureReason; readonly data?: Uint8Array }

export type AuthFailureReason =
  | 'bad-credentials'
  | 'unknown-user'
  | 'disabled'
  | 'mechanism-unavailable'
  | 'malformed'
  | 'aborted'
  | 'temporary'
  | 'too-many-attempts'

/** What a mechanism knows about the connection it authenticates. */
export interface SaslContext {
  readonly protocol: Protocol
  readonly remoteIp: string
  readonly tls: TlsInfo | null
  /** `smtp`, `imap`, ...: the GSS service name SCRAM and OAUTHBEARER carry. */
  readonly service: string
  readonly host: string
  /** RFC 5929 tls-server-end-point binding of the certificate this connection presented (`tlsServerEndPoint()`). */
  readonly tlsServerEndPoint?: Uint8Array | null
  /** Session id for log lines. */
  readonly sessionId?: string
}

export interface SaslExchange {
  /** First call gets the initial response (null when absent, empty for `=`). */
  step(response: Uint8Array | null, signal?: Cancellable): Promise<SaslStep>
  abort(): void
}

/** A mechanism plugin. Registered on `saslMechanismsExtensionPoint`. */
export interface SaslMechanism {
  readonly name: MechanismName
  /** Needs TLS before it is offered (PLAIN, LOGIN: 06 M16). */
  readonly requiresTls: boolean
  /** -PLUS mechanisms need a channel binding from TlsInfo. */
  readonly channelBinding: boolean
  /** Credential kinds the mechanism can verify, for matching against directory capabilities. */
  readonly verifies: readonly ('password' | 'scram' | 'token' | 'certificate')[]
  start(ctx: SaslContext): SaslExchange
}

/**
 * The shared SASL service: SMTP AUTH, IMAP AUTHENTICATE/LOGIN, POP3, ManageSieve, JMAP and DAV call the same instance.
 * Every failure is reported to the ban service before the result returns.
 */
export interface SaslService {
  /** Mechanisms to advertise on this connection, after TLS and policy filters. */
  mechanisms(ctx: SaslContext): readonly MechanismName[]
  start(mechanism: MechanismName, ctx: SaslContext): SaslExchange | null
  /** IMAP LOGIN and POP3 USER/PASS: a PLAIN exchange without the framing. */
  verifyPassword(username: string, password: string, ctx: SaslContext, signal?: Cancellable): Promise<AuthResult>
  /**
   * Whether the login that gave `identity` still holds (`Authenticator.current`): long sessions ask again after a
   * credential change. Absent: a login holds until the session ends.
   */
  holds?(identity: AuthIdentity, signal?: Cancellable): Promise<boolean>
}

export type AuthResult =
  | { readonly ok: true; readonly identity: AuthIdentity }
  | { readonly ok: false; readonly reason: AuthFailureReason; readonly error?: HarakaError }
