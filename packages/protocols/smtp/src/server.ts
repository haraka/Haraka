import type { SmtpCommand } from './commands.ts'
import type { ExtensionRegistry, SmtpLimits } from './extensions.ts'
import type { Engine, Reply } from './protocol.ts'

export type SmtpProtocolError =
  | 'line-too-long'
  /**
   * A bare CR in a command, a bare CR or LF where `bareLineEndings: 'reject'`, or a line of only a dot beside one in
   * DATA (SMTP smuggling defence).
   */
  | 'bare-line-ending'
  /** A NUL in a DATA line (SMTP smuggling defence; BDAT may carry NUL). */
  | 'nul-in-data'
  | 'syntax'
  | 'bad-sequence'
  /**
   * A line pipelined after end of DATA, answered 503 (GHSA-rp4q-8m6x-c43c). RFC 2920 §3.1 allows a client to send it,
   * so sessions log it without counting it against the client.
   */
  | 'pipelined-after-data'
  /**
   * DATA (554) or BDAT (503, chunk discarded) pipelined behind RCPTs that all failed. RFC 2920 §3.1 allows a client to
   * send it, so sessions log it without counting it against the client.
   */
  | 'no-valid-recipients'
  /** Client sent before the banner or before a non-pipelinable reply (early talker). */
  | 'early-talker'
  | 'non-ascii'
  | 'too-many-errors'
  | 'message-too-large'
  | 'bdat-size'

export type SmtpServerEvent =
  | { readonly type: 'command'; readonly command: SmtpCommand; readonly raw: string; readonly pipelined: boolean }
  /** Message bytes after dot-unstuffing (or BDAT chunk bytes), in order, scanned per chunk (00 §3.2.3). `last` marks end of data. */
  | { readonly type: 'data'; readonly bytes: Uint8Array; readonly last: boolean }
  /** A SASL continuation line during AUTH, base64 as sent; `*` is a client abort (RFC 4954). Never logged raw. */
  | { readonly type: 'auth-response'; readonly response: string }
  | { readonly type: 'protocol-error'; readonly error: SmtpProtocolError; readonly raw?: string }
  | { readonly type: 'closed'; readonly error?: Error }

/**
 * After sending `reply`, the engine switches mode. When omitted, the code decides: 354 `data`, 334 `auth-continue`,
 * 221/421 `close`, anything else `command`.
 */
export type ReplyThen = 'command' | 'data' | 'auth-continue' | 'starttls' | 'close'

export type SmtpServerInput =
  | { readonly type: 'banner'; readonly reply: Reply }
  | { readonly type: 'reply'; readonly reply: Reply; readonly after?: ReplyThen }
  /** LMTP: one reply per accepted recipient after end of data (RFC 2033 §4.2), in RCPT order. */
  | { readonly type: 'lmtp-replies'; readonly replies: readonly Reply[] }
  | { readonly type: 'extensions-changed' }
  /** Stop reading the socket while the session cannot keep up with DATA (its spool is behind), and start again. */
  | { readonly type: 'pause-reading' }
  | { readonly type: 'resume-reading' }

export interface SmtpServerOptions {
  readonly mode: 'smtp' | 'lmtp'
  readonly extensions: ExtensionRegistry
  /** RFC 5321 §4.5.3.1.4: 512 octets incl. CRLF for command lines. */
  readonly maxCommandLine: number
  /** RFC 5321 §4.5.3.1.6: 1000 octets incl. CRLF for text lines. */
  readonly maxDataLine: number
  readonly maxMessageBytes: number
  readonly maxErrors: number
  readonly limits: SmtpLimits
  /**
   * 2026 smuggling rules: `reject` refuses a bare CR or LF in DATA and a command ending in a bare LF; `normalise` turns
   * them into CRLF; never `accept`.
   */
  readonly bareLineEndings: 'reject' | 'normalise'
  /**
   * A HELO/EHLO name that is not a host name or address literal goes to the session as `invalid` (v3 #3724: the
   * session uses the client's address literal). Otherwise it gets 501.
   */
  readonly acceptInvalidHello?: boolean
  /** Delay before the banner; input arriving earlier is an `early-talker` error. */
  readonly earlyTalkerDelayMs: number
}

export type SmtpServerEngine = Engine<SmtpServerInput, SmtpServerEvent>
export type SmtpServerEngineFactory = (opts: SmtpServerOptions) => SmtpServerEngine
