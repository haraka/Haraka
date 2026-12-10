import type { ProxyInfo, TlsInfo } from '@haraka/core'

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

/** What the driver learned before the engine saw a byte. */
export interface ConnectionInfo {
  readonly remote: { readonly ip: string; readonly port: number }
  readonly local: { readonly ip: string; readonly port: number }
  readonly proxy: ProxyInfo | null
  readonly tls: TlsInfo | null
}
