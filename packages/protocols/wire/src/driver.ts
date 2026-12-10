import type { CertStore, ListenerInfo, LogContext, Logger, MaybePromise, SessionId } from '@haraka/core'
import type { ConnectionInfo, Engine } from './engine.ts'

export interface TlsOptions {
  /** `starttls`: plaintext until the engine asks; `implicit`: TLS before the first byte (RFC 8314). */
  readonly mode: 'none' | 'starttls' | 'implicit'
  readonly certStore: CertStore
  readonly minVersion?: 'TLSv1.2' | 'TLSv1.3'
  readonly ciphers?: string
  readonly requestClientCert?: boolean
  readonly ca?: readonly (string | Uint8Array)[]
  /** Server side: the OCSP response to staple for a certificate and its issuer (DER), or null. */
  readonly ocsp?: (cert: Uint8Array, issuer: Uint8Array | null) => Promise<Uint8Array | null>
  /** A client's certificate (PEM), sent when the server asks for one. */
  readonly clientCert?: { readonly key: string | Uint8Array; readonly cert: string | Uint8Array }
  readonly alpn?: readonly string[]
  readonly handshakeTimeoutMs?: number
}

export interface ProxyOptions {
  readonly enabled: boolean
  readonly versions: readonly (1 | 2)[]
  /** Only these sources may send a PROXY header; others are closed (CIDRs). */
  readonly trusted: readonly string[]
  /** v3's hardcoded 30 s, now configurable. */
  readonly headerTimeoutMs: number
}

export interface TimeoutOptions {
  /** Inactivity before the engine is told `timer: idle` (SMTP 421, IMAP BYE). */
  readonly idleMs: number
  /** Close a peer that does not read our writes for this long. */
  readonly writeStallMs: number
}

export interface BackpressureOptions {
  /** Pause reading while the engine has this many unparsed bytes. */
  readonly readHighWaterMark: number
  /** Pause reading while this many bytes are queued for writing. */
  readonly writeHighWaterMark: number
  /** Batch all writes of one turn into one corked write. Default true. TCP_NODELAY is set only with batching on. */
  readonly corkPerTurn: boolean
  /**
   * Maximum allowed COMPRESS=DEFLATE expansion ratio once inflated output exceeds `inflateMinBytes` (default 100).
   * Connections exceeding this ratio are destroyed as decompression bombs. Set to 0 to disable.
   */
  readonly maxInflateRatio?: number
  /**
   * Minimum inflated bytes in the sliding window before `maxInflateRatio` is enforced (default 1 MiB). Keeps small
   * highly-compressible commands and ASCII APPEND literals well below the trigger.
   */
  readonly inflateMinBytes?: number
}

/** Caps on open connections; 0 is no cap. Over a cap the handler's `refuse` bytes are written and the socket closed. */
export interface ConnectionLimits {
  /** On the listener, counting connections still in PROXY or TLS setup. */
  readonly max: number
  /** From one client address (after PROXY); IPv6 addresses count by their /64, the usual allocation to one host. */
  readonly perIp: number
}

export interface DriverOptions {
  readonly listener: ListenerInfo
  readonly tls: TlsOptions
  readonly proxy: ProxyOptions
  readonly timeouts: TimeoutOptions
  readonly backpressure: BackpressureOptions
  /** Protocol-level byte logging at level `protocol`, with secrets (AUTH, LOGIN) redacted by the engine's events. */
  readonly logProtocol: boolean
  /** Unset: no caps (outbound `connect`, tests). */
  readonly connections?: ConnectionLimits
}

/** The live connection as the protocol session sees it. */
export interface DriverConnection<In> {
  readonly id: SessionId
  readonly info: ConnectionInfo
  /** Bound to `conn_id` from accept onwards (00 §3.2.14). */
  readonly log: Logger
  /** Aborts on disconnect, drain deadline or shutdown, with an AbortError reason (`ABORT_DISCONNECT`, ...). */
  readonly signal: AbortSignal
  submit(input: In): void
  /** Rebinds the logger, e.g. when a transaction or IMAP command starts. */
  rebind(context: Partial<LogContext>): void
  close(reason: string): void
}

/**
 * Binds one engine to one accepted socket. The protocol session receives engine events in order; `onEvent` returning a
 * promise does not block parsing (pipelining) but events are delivered one at a time.
 */
export interface ProtocolHandler<In, Ev> {
  createEngine(info: ConnectionInfo): Engine<In, Ev>
  /** The connection is set up and reading is about to start: send the greeting (SMTP 220, IMAP `* OK`). */
  onOpen?(conn: DriverConnection<In>): MaybePromise<void>
  onEvent(event: Ev, conn: DriverConnection<In>): MaybePromise<void>
  onClose?(conn: DriverConnection<In>, error?: Error): MaybePromise<void>
  /** The protocol's refusal of a connection over a `ConnectionLimits` cap (SMTP 421, IMAP BYE), sent in plaintext. */
  refuse?(): Uint8Array
}

export interface ListenerSpec<In, Ev> {
  readonly options: DriverOptions
  readonly handler: ProtocolHandler<In, Ev>
  /** Linux: SO_REUSEPORT so the kernel balances workers (00 §3.2.6). */
  readonly reusePort: boolean
  /** A real setting; v3's 0 was ignored (00 §10). */
  readonly backlog: number
}

export interface RunningListener {
  readonly info: ListenerInfo
  readonly connections: number
  /** Stop accepting; abort sessions after `deadlineMs`. */
  drain(deadlineMs: number): Promise<void>
}

export interface ConnectTarget {
  /** The address dialled. */
  readonly host: string
  readonly port: number
  readonly tls?: TlsOptions
  /** The name sent as SNI and checked against the server certificate; `host` by default. */
  readonly servername?: string
  /** The source IP to bind. */
  readonly localAddress?: string
}

export interface WireDriver {
  listen<In, Ev>(spec: ListenerSpec<In, Ev>, log: Logger): Promise<RunningListener>
  /** Drive an engine over an already-connected socket (outbound client, LMTP to a store). */
  connect<In, Ev>(
    target: ConnectTarget,
    handler: ProtocolHandler<In, Ev>,
    log: Logger,
    signal?: AbortSignal,
  ): Promise<DriverConnection<In>>
}
