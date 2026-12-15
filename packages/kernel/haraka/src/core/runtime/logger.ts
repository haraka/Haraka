import { AsyncLocalStorage } from 'node:async_hooks'

import type { LogContext, LogFields, Logger, LogLevel, LogMethod, LogRecord, LogSink } from '../log.ts'

/** v3's numeric order: a lower number is more severe (logger.js). */
export const LOG_LEVELS: Readonly<Record<LogLevel, number>> = {
  data: 9,
  protocol: 8,
  debug: 7,
  info: 6,
  notice: 5,
  warn: 4,
  error: 3,
  crit: 2,
  alert: 1,
  emerg: 0,
}

const LEVEL_NAMES = Object.keys(LOG_LEVELS) as LogLevel[]

/**
 * The session a plugin-level logger falls back to (00 §3.2.14.2). The kernel enters it once per phase for chains that
 * hold a logger without context (legacy plugins, native plugins with `setup`).
 */
export const logScope = new AsyncLocalStorage<LogContext>()

const hasId = (c: LogContext): boolean =>
  c.txn_id !== undefined || c.conn_id !== undefined || c.queue_id !== undefined || c.scope !== undefined

/** The id slot of a text line: `txn_id ?? conn_id ?? queue_id ?? scope`. */
export const idSlot = (c: LogContext): string => c.txn_id ?? c.conn_id ?? c.queue_id ?? c.scope ?? '-'

function errorOf(e: Error): NonNullable<LogRecord['err']> {
  const code = (e as { code?: unknown }).code
  return {
    name: e.name,
    message: e.message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(e.stack === undefined ? {} : { stack: e.stack }),
  }
}

interface LoggerState {
  threshold: number
}

class ContextLogger implements Logger {
  readonly context: LogContext
  readonly #sinks: readonly LogSink[]
  readonly #state: LoggerState
  /** A plugin-level logger: a line without ids takes them from `logScope`, else `fallback`. */
  readonly #scoped: boolean

  /** Level methods, built on first use: most loggers (one per session) only ever call one or two. */
  #methods: { [L in LogLevel]?: LogMethod } | undefined

  constructor(sinks: readonly LogSink[], context: LogContext, state: LoggerState, scoped: boolean) {
    this.#sinks = sinks
    this.context = context
    this.#state = state
    this.#scoped = scoped
  }

  #level(level: LogLevel): LogMethod {
    this.#methods ??= {}
    let m = this.#methods[level]
    if (m === undefined) {
      m = this.#method(level)
      this.#methods[level] = m
    }
    return m
  }

  get data(): LogMethod {
    return this.#level('data')
  }

  get protocol(): LogMethod {
    return this.#level('protocol')
  }

  get debug(): LogMethod {
    return this.#level('debug')
  }

  get info(): LogMethod {
    return this.#level('info')
  }

  get notice(): LogMethod {
    return this.#level('notice')
  }

  get warn(): LogMethod {
    return this.#level('warn')
  }

  get error(): LogMethod {
    return this.#level('error')
  }

  get crit(): LogMethod {
    return this.#level('crit')
  }

  get alert(): LogMethod {
    return this.#level('alert')
  }

  get emerg(): LogMethod {
    return this.#level('emerg')
  }

  #method(level: LogLevel): LogMethod {
    const n = LOG_LEVELS[level]
    return (msg, fields) => {
      if (n > this.#state.threshold) return
      this.#write(level, msg, fields)
    }
  }

  #write(level: LogLevel, msg: string, fields: LogFields | Error | undefined): void {
    let context = this.context
    if (this.#scoped) {
      const store = logScope.getStore()
      if (store !== undefined) context = { ...store, ...context }
      if (!hasId(context)) context = { ...context, scope: 'boot' }
    }
    const record: LogRecord =
      fields instanceof Error
        ? { ...context, time: Date.now(), level, msg, err: errorOf(fields) }
        : fields === undefined
          ? { ...context, time: Date.now(), level, msg }
          : { ...context, time: Date.now(), level, msg, fields }
    for (const sink of this.#sinks) sink.write(record)
  }

  child(context: Partial<LogContext>): Logger {
    // the child reads its parent's threshold until its own setLevel shadows it
    const state: LoggerState = Object.create(this.#state)
    return new ContextLogger(this.#sinks, { ...this.context, ...context }, state, this.#scoped)
  }

  isLevelEnabled(level: LogLevel): boolean {
    return LOG_LEVELS[level] <= this.#state.threshold
  }

  setLevel(level: LogLevel): void {
    this.#state.threshold = LOG_LEVELS[level]
  }
}

export interface LoggerOptions {
  readonly sinks: readonly LogSink[]
  readonly level?: LogLevel
}

/** A root logger bound to a process scope (`boot`, `worker:0`). Children bind session and transaction ids. */
export function createLogger(options: LoggerOptions, context: LogContext): Logger {
  return new ContextLogger(options.sinks, context, { threshold: LOG_LEVELS[options.level ?? 'info'] }, false)
}

/**
 * A logger for code that holds no session: plugin-level loggers and libraries. A line takes the ids of the phase it
 * was written from (`logScope`), so a callback started inside a hook still carries them; outside any phase it is
 * marked `[boot]` unless `context` names a scope.
 */
export function createScopedLogger(options: LoggerOptions, context: LogContext = {}): Logger {
  return new ContextLogger(options.sinks, context, { threshold: LOG_LEVELS[options.level ?? 'info'] }, true)
}

/**
 * C0 controls but the line breaks the sinks split or escape, DEL, and C1 controls: in a client's HELO name or a header,
 * ESC or U+009B (CSI) would drive the terminal that shows the log.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g
const printable = (s: string): string => s.replace(CONTROL, '?')

const quoteLogfmt = (text: string): string => {
  const s = printable(text)
  return /^[^\s="\\]+$/.test(s)
    ? s
    : `"${s
        .replace(/["\\]/g, (c) => `\\${c}`)
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')}"`
}

/** Any line break: a bare CR ends a line for many log readers too. */
const BREAK = /\r\n|\r|\n/

function lines(record: LogRecord): string[] {
  const out = record.msg.split(BREAK)
  if (record.err?.stack !== undefined) out.push(...record.err.stack.split(BREAK).slice(1))
  else if (record.err !== undefined) {
    const [first, ...more] = `${record.err.name}: ${record.err.message}`.split(BREAK)
    out[0] = `${out[0]} ${first}`
    out.push(...more)
  }
  return out.map(printable)
}

/**
 * The tracing service sets this when it runs: text lines then carry `trace_id` as the JSON and logfmt sinks always do
 * (LogContext.trace_id). Off, v3's text format stays byte for byte what log parsers expect (01 §10 C4).
 */
export const textTraceIds: { enabled: boolean } = { enabled: false }

/**
 * v3's text format: `[LEVEL] [<id>] [<origin>] message`. Each line of a multi-line message or stack trace repeats the
 * id (00 §3.2.14.5).
 */
export function textSink(write: (line: string) => void): LogSink {
  return {
    format: 'text',
    write(record) {
      const head = `[${record.level.toUpperCase()}] [${idSlot(record)}] [${record.origin ?? 'core'}] `
      const fields: string[] = []
      if (textTraceIds.enabled && record.trace_id !== undefined) fields.push(`trace_id=${record.trace_id}`)
      if (record.fields !== undefined)
        for (const [k, v] of Object.entries(record.fields)) fields.push(`${k}=${quoteLogfmt(String(v))}`)
      const tail = fields.length ? ` ${fields.join(' ')}` : ''
      const [first = '', ...rest] = lines(record)
      write(`${head}${first}${tail}`)
      for (const line of rest) write(`${head}${line}`)
    },
  }
}

export function jsonSink(write: (line: string) => void): LogSink {
  return { format: 'json', write: (record) => write(JSON.stringify(record)) }
}

export function logfmtSink(write: (line: string) => void): LogSink {
  return {
    format: 'logfmt',
    write(record) {
      const { fields, err, ...rest } = record
      const flat: Record<string, unknown> = { ...rest, ...fields }
      if (err !== undefined) flat.err = `${err.name}: ${err.message}`
      write(
        Object.entries(flat)
          .map(([k, v]) => `${k}=${quoteLogfmt(String(v))}`)
          .join(' '),
      )
    },
  }
}

export const isLogLevel = (value: string): value is LogLevel => LEVEL_NAMES.includes(value as LogLevel)
