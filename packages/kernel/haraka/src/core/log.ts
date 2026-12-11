import type { AccountId, CommandId, PluginName, QueueId, SessionId, TenantId, TraceId, TransactionId } from './ids.ts'

/** v3's levels, kept so `loglevel` files and per-plugin levels keep their meaning. */
export type LogLevel = 'data' | 'protocol' | 'debug' | 'info' | 'notice' | 'warn' | 'error' | 'crit' | 'alert' | 'emerg'

/**
 * Where a line belongs when no session exists. Never empty: text logs print it in the id slot (`[boot]`). 00 §3.2.14.7.
 */
export type ProcessScope =
  | 'boot'
  | 'config'
  | 'shutdown'
  | 'supervisor'
  | `worker:${number}`
  | `store:${number}`
  | 'admin'

/**
 * The ids bound to a logger. Set once when the session, transaction, delivery or command starts; never looked up
 * per line. Text format: `[LEVEL] [<txn_id ?? conn_id ?? queue_id ?? scope>] [<origin>] message`.
 */
export interface LogContext {
  readonly scope?: ProcessScope
  readonly conn_id?: SessionId
  readonly txn_id?: TransactionId
  readonly queue_id?: QueueId
  readonly cmd_id?: CommandId
  readonly trace_id?: TraceId
  readonly tenant?: TenantId
  readonly account?: AccountId
  /** Plugin name or core module (`smtp`, `outbound`, `store-sqlite`). */
  readonly origin?: PluginName | string
}

export type LogFields = Readonly<Record<string, unknown>>

/** One line as the JSON and logfmt sinks write it. The field names are a stable schema. */
export interface LogRecord extends LogContext {
  readonly time: number
  readonly level: LogLevel
  readonly msg: string
  readonly fields?: LogFields
  readonly err?: { readonly name: string; readonly message: string; readonly code?: string; readonly stack?: string }
}

export type LogMethod = (msg: string, fields?: LogFields | Error) => void

/**
 * The only logger interface in v4. Core hands out no logger without a context: `ctx.log` is bound to the session or
 * transaction; a plugin-level logger resolves the current session through AsyncLocalStorage (00 §3.2.14.2).
 * Each line of a multi-line message repeats the ids.
 */
export interface Logger {
  readonly context: LogContext
  child(context: Partial<LogContext>): Logger
  isLevelEnabled(level: LogLevel): boolean
  /** Changes this logger's and its children's threshold at runtime (per-plugin levels). */
  setLevel(level: LogLevel): void
  data: LogMethod
  protocol: LogMethod
  debug: LogMethod
  info: LogMethod
  notice: LogMethod
  warn: LogMethod
  error: LogMethod
  crit: LogMethod
  alert: LogMethod
  emerg: LogMethod
}

export type LogFormat = 'text' | 'json' | 'logfmt'

export interface LogSink {
  readonly format: LogFormat
  write(record: LogRecord): void
  flush?(): Promise<void>
}
