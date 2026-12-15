import type { Protocol } from './context.ts'
import type { DecidedBy, Reply } from './decision.ts'
import type { PluginName, SessionId, TraceId, TransactionId } from './ids.ts'

/** The session and transaction a message belongs to; null outside a session (connect_init, init_master). */
export interface DiagnosticIds {
  readonly session: SessionId | null
  readonly txn: TransactionId | null
}

/** The protocols sessions and commands are counted for: the line protocols, HTTP, and the HTTP-based JMAP and DAV. */
export type SessionProtocol = Protocol | 'jmap' | 'dav'

/**
 * `node:diagnostics_channel` names and their message types (00 §3.2.9). Metrics and OTel subscribe; nothing is built
 * when nobody subscribes. Other packages export their own channel maps, composed like hook maps.
 */
export interface DiagnosticChannels {
  'haraka:session:start': {
    readonly session: SessionId
    readonly protocol: SessionProtocol
    /** The SMTP session's trace id (the W3C one OTel continues); the other protocols' ids are their own. */
    readonly traceId?: TraceId
  }
  'haraka:session:end': {
    readonly session: SessionId
    readonly protocol: SessionProtocol
    readonly durationMs: number
  }
  'haraka:transaction:start': { readonly session: SessionId; readonly txn: TransactionId }
  'haraka:transaction:end': {
    readonly txn: TransactionId
    readonly outcome: 'queued' | 'rejected' | 'tempfailed' | 'reset' | 'aborted'
  }
  /** Published once the call's outcome is known: a promise's `durationMs` is its total. */
  'haraka:hook': {
    readonly hook: string
    readonly plugin: PluginName
    readonly durationMs: number
    readonly async: boolean
  } & DiagnosticIds
  /** One HTTP request of the shared listener, once answered: the mount's prefix (empty: none matched), the status or `aborted`. */
  'haraka:http:request': {
    readonly mount: string
    readonly method: string
    readonly status: string
    readonly durationMs: number
  }
  /** A listener cap or a ban refused a connection before the greeting: the cap's name, or `banned`. */
  'haraka:listener:refused': { readonly protocol: Protocol; readonly reason: string }
  /** A connection's reader stopped while its spool's backlog waits for the disk. */
  'haraka:spool:pause': { readonly session: string }
  /** A check's findings once known, or `skip` with why it did not run (its `when`, a missing need). */
  'haraka:check': {
    readonly plugin: PluginName
    readonly hook: string
    readonly findings?: Readonly<Record<string, unknown>>
    readonly skip?: string
  } & DiagnosticIds
  'haraka:decision': { readonly decidedBy: DecidedBy; readonly reply?: Reply } & DiagnosticIds
  'haraka:plugin:error': { readonly hook: string; readonly plugin: PluginName; readonly error: unknown } & DiagnosticIds
  /** One command of a line protocol (IMAP, POP3) or one JMAP method call, once answered. */
  'haraka:command': {
    readonly protocol: SessionProtocol
    readonly command: string
    /** The tagged response's status (`OK`, `NO`, `BAD`), `error` for a failed JMAP method. */
    readonly status: string
    readonly durationMs: number
  } & DiagnosticIds
}

export type DiagnosticChannelName = keyof DiagnosticChannels & string
