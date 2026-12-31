import type { AccountId, CommandId, PluginName, QueueId, SessionId, TenantId, TraceId, TransactionId } from './ids.ts'

/** v3's levels, kept so `loglevel` files and per-plugin levels keep their meaning. */
export type LogLevel = 'data' | 'protocol' | 'debug' | 'info' | 'notice' | 'warn' | 'error' | 'crit' | 'alert' | 'emerg'

/** Where a log line belongs when no session exists; text logs print it in the id slot, such as `[boot]`. */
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

/** Structured fields added to a log line. */
export type LogFields = Readonly<Record<string, unknown>>

/** One line as the JSON and logfmt sinks write it. The field names are a stable schema. */
export interface LogRecord extends LogContext {
  readonly time: number
  readonly level: LogLevel
  readonly msg: string
  readonly fields?: LogFields
  readonly err?: { readonly name: string; readonly message: string; readonly code?: string; readonly stack?: string }
}

/**
 * A log call: the message, then structured fields or an Error; v3 took the plugin or connection as the first argument.
 */
export type LogMethod = (msg: string, fields?: LogFields | Error) => void

/**
 * The only logger in v4: `ctx.log` is bound to the session or transaction and the plugin, and a plugin-level logger
 * resolves the current session through AsyncLocalStorage. Each line of a multi-line message repeats the ids.
 * @v3 connection.loginfo
 * @v3 this.loginfo
 */
export interface Logger {
  /** The ids and the origin added to every line. */
  readonly context: LogContext
  /** A logger with more context. */
  child(context: Partial<LogContext>): Logger
  /** True when a line at `level` would be written. */
  isLevelEnabled(level: LogLevel): boolean
  /** Changes this logger's and its children's threshold at runtime (per-plugin levels). */
  setLevel(level: LogLevel): void
  /**
   * Raw protocol data, the most verbose level.
   * @v3 connection.logdata
   */
  data: LogMethod
  /**
   * Protocol lines: commands and replies.
   * @v3 connection.logprotocol
   */
  protocol: LogMethod
  /**
   * Detail for debugging.
   * @v3 connection.logdebug
   */
  debug: LogMethod
  /**
   * Ordinary events.
   * @v3 connection.loginfo
   */
  info: LogMethod
  /**
   * Ordinary events worth noting.
   * @v3 connection.lognotice
   */
  notice: LogMethod
  /**
   * Something unexpected that was handled.
   * @v3 connection.logwarn
   */
  warn: LogMethod
  /**
   * An operation failed.
   * @v3 connection.logerror
   */
  error: LogMethod
  /**
   * A failure that needs attention.
   * @v3 connection.logcrit
   */
  crit: LogMethod
  /**
   * A failure that needs attention at once.
   * @v3 connection.logalert
   */
  alert: LogMethod
  /**
   * The server cannot go on.
   * @v3 connection.logemerg
   */
  emerg: LogMethod
}

export type LogFormat = 'text' | 'json' | 'logfmt'

export interface LogSink {
  readonly format: LogFormat
  write(record: LogRecord): void
  flush?(): Promise<void>
}
