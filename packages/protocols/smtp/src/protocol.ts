// The types and helpers haraka shares with this package: SMTP data, the sans-IO engine contract between an engine and
// the driver that owns its socket, and line safety. They live here so this package needs nothing from haraka; haraka
// re-exports them, and its wire drives every engine (IMAP, POP3 and ManageSieve too) through this contract. This file
// imports nothing, so a browser build that reaches haraka's core types does not pull in the engines.

/**
 * ESMTP MAIL/RCPT parameters; keys are upper-case, and a keyword with no `=value` maps to `true`, where v3 gave `null`.
 */
export type EsmtpParams = Readonly<Record<string, string | true>>

/** RFC 3461 DSN parameters on one recipient. */
export interface RecipientDsn {
  /** The RFC 3461 `NOTIFY` values. */
  readonly notify?: readonly ('NEVER' | 'SUCCESS' | 'FAILURE' | 'DELAY')[]
  /** The RFC 3461 `ORCPT`: the original recipient. */
  readonly orcpt?: { readonly type: string; readonly address: string }
}

/** RFC 3463 enhanced status code. The class digit must agree with the reply code's first digit. */
export type EnhancedStatus = `${2 | 4 | 5}.${number}.${number}`

/** A reply as written to the wire, after the reply table resolved code and default text. */
export interface Reply {
  /** The reply code. */
  readonly code: number
  /** The RFC 3463 enhanced status code. */
  readonly enhanced?: EnhancedStatus
  /** The text lines, without line endings. */
  readonly lines: readonly string[]
}

/**
 * The TLS session of a connection.
 * @v3 connection.tls
 */
export interface TlsInfo {
  /**
   * The TLS protocol version, such as `TLSv1.3`.
   * @v3 connection.tls.cipher.version
   */
  readonly version: string
  /**
   * The cipher suite name.
   * @v3 connection.tls.cipher.name
   */
  readonly cipher: string
  /** Key-exchange group, e.g. `X25519MLKEM768` (post-quantum hybrid). Node reports it on client sockets only. */
  readonly group: string | null
  /** The server name the client asked for. */
  readonly sni: string | null
  /** The application protocol the client and server agreed on. */
  readonly alpn: string | null
  /**
   * True when the client certificate verified against the configured CAs.
   * @v3 connection.tls.verified
   */
  readonly verified: boolean
  /**
   * Why verification failed; null when it did not.
   * @v3 connection.tls.verifyError
   */
  readonly verifyError: string | null
  /**
   * The client certificate: `subject` is the certificate subject's CN and `emailAddress` its emailAddress attribute,
   * when it has one.
   * @v3 connection.tls.peerCertificate
   */
  readonly peer: {
    readonly subject: string
    readonly fingerprint256: string
    readonly emailAddress?: string
  } | null
  /** The certificates the peer sent (DER), leaf first: DANE matches TLSA records against them (RFC 7672). */
  readonly peerChain?: readonly Uint8Array[]
  /** RFC 9266 tls-exporter channel binding, for SCRAM-*-PLUS. */
  exportChannelBinding(): Uint8Array
}

/** Timer names an engine may arm; the driver owns the clocks so engines stay pure. */
export type TimerName = 'idle' | 'pre-auth' | 'data' | 'literal' | 'idle-command' | 'handshake' | (string & {})

/**
 * What an engine asks of its driver. The driver performs `write`s of one turn as one corked write (05 §8.1 item 10).
 * An engine never touches a socket, timer or clock.
 */
export type EngineAction<Ev> =
  | { readonly type: 'event'; readonly event: Ev }
  | { readonly type: 'write'; readonly bytes: Uint8Array }
  /** Stream bytes from a source (IMAP BODY[] from the blob store) with backpressure; later writes queue behind it. */
  | { readonly type: 'write-stream'; readonly source: ReadableStream<Uint8Array> }
  /** Upgrade after the queued writes are flushed (STARTTLS reply first, then the handshake). */
  | { readonly type: 'starttls' }
  /**
   * RFC 4978 COMPRESS=DEFLATE: swap the stream after the queued writes. `pending`: bytes the engine read behind the
   * command, already compressed; the inflater gets them first.
   */
  | { readonly type: 'compress'; readonly algorithm: 'deflate'; readonly pending?: Uint8Array }
  /** Stop delivering bytes to `push` (DATA spool backpressure, a pending literal decision). */
  | { readonly type: 'pause-reading' }
  | { readonly type: 'resume-reading' }
  | { readonly type: 'set-timer'; readonly name: TimerName; readonly ms: number }
  | { readonly type: 'clear-timer'; readonly name: TimerName }
  /** Flush queued writes, then end the connection. */
  | { readonly type: 'close' }

export type TransportEvent =
  | { readonly type: 'tls-established'; readonly tls: TlsInfo }
  | { readonly type: 'tls-failed'; readonly error: Error }
  | { readonly type: 'compressed' }
  | { readonly type: 'timer'; readonly name: TimerName }
  /** The peer half-closed or the socket closed or errored. After this the engine emits no writes. */
  | { readonly type: 'eof'; readonly error?: Error }
  /** Queued writes drained below the low-water mark. */
  | { readonly type: 'drained' }

/**
 * A sans-IO protocol engine (00 §3.2.1, 08 §4): bytes in, actions out. `In` is what the session layer submits
 * (replies, responses, literal decisions); `Ev` is what it receives (commands, data chunks, literal announcements).
 * Splitting the same bytes at any point must give the same actions (the chunk-invariance oracle).
 */
export interface Engine<In, Ev> {
  push(bytes: Uint8Array): readonly EngineAction<Ev>[]
  submit(input: In): readonly EngineAction<Ev>[]
  transport(event: TransportEvent): readonly EngineAction<Ev>[]
  /** Bytes buffered but not yet parsed; the driver pauses reading above its high-water mark. */
  readonly buffered: number
}

/** C0 controls, DEL and C1: RFC 4013 §2.3 prohibits them in SASLprep strings (C.2.1, and C1 in C.2.2). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/** True when `value` holds CR, LF, NUL, TAB or another C0/C1 control or DEL. */
export const hasControl = (value: string): boolean => CONTROL.test(value)

/**
 * A value a line-safety check refused. It has the `code` and `temporary` of haraka's errors, so haraka treats it as
 * one of them (`HarakaError`'s `instanceof` matches those fields).
 */
export class UnsafeValueError extends Error {
  readonly code = 'UNSAFE_VALUE'
  readonly temporary = false

  constructor(message: string) {
    super(message)
    this.name = 'UnsafeValueError'
  }
}

/**
 * Untrusted text about to become a token of a line- or delimiter-based protocol (SMTP client commands, vpopmaild,
 * policy delegation). Throws `UNSAFE_VALUE` for a control character, so a CR/LF can never start a second command.
 */
export function assertLineSafe(value: string, what: string): string {
  if (hasControl(value)) throw new UnsafeValueError(`${what} contains a control character`)
  return value
}
