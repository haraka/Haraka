import util from 'node:util'

import { idSlot, logScope } from '@haraka/core'

export const levels = {
  DATA: 9,
  PROTOCOL: 8,
  DEBUG: 7,
  INFO: 6,
  NOTICE: 5,
  WARN: 4,
  ERROR: 3,
  CRIT: 2,
  ALERT: 1,
  EMERG: 0,
}
const levelNames = Object.keys(levels)
const levelOf: Readonly<Record<string, number>> = levels

export const formats = { DEFAULT: 'DEFAULT', LOGFMT: 'LOGFMT', JSON: 'JSON' } as const

type Sink = (line: string) => void

export interface Logger {
  levels: Record<string, number>
  formats: typeof formats
  loglevel: number
  format: string
  timestamps: boolean
  /** Lines from outside any session and phase carry this scope marker instead of v3's empty `-` (00 §3.2.14.7). */
  outsideScope: string
  sink: Sink
  would_log(level: number): boolean
  set_loglevel(level: unknown): void
  set_format(format?: string): void
  set_timestamps(value: unknown): void
  log(level: string, data: string): boolean
  log_if_level(level: string, key: string, origin?: unknown): (...args: unknown[]) => boolean
  add_log_methods(object: unknown, origin?: unknown): void
  [k: string]: unknown
}

const scopeOf = (data: object): string | undefined => {
  const name = data.constructor?.name
  if (name === 'Connection') {
    const c = data as { uuid: string; tran_count: number }
    return c.tran_count > 0 ? `${c.uuid}.${c.tran_count}` : c.uuid
  }
  if (name === 'Transaction') return (data as { uuid: string }).uuid
  return undefined
}

function stringify(obj: Record<string, unknown>) {
  let str = ''
  for (const [key, v] of Object.entries(obj)) {
    const s = v == null ? '' : String(v)
    str += /(^$|[ ="\\\r\n])/.test(s)
      ? `${key}="${s.replace(/["\\\r\n]/g, (c) => ({ '"': '\\"', '\\': '\\\\', '\r': '\\r', '\n': '\\n' })[c] as string)}" `
      : `${key}=${s} `
  }
  return str.trim()
}

export const logger: Logger = {
  levels,
  formats,
  loglevel: levels.WARN,
  format: formats.DEFAULT,
  timestamps: false,
  outsideScope: 'boot',
  sink: (line) => void process.stdout.write(`${line}\n`),

  would_log: (level) => logger.loglevel >= level,

  set_loglevel(level) {
    if (level === undefined || level === null) return
    // biome-ignore lint/correctness/useParseIntRadix: v3 parses without a radix, so `0x10` is 16
    logger.loglevel = typeof level === 'string' ? (levelOf[level.toUpperCase()] as number) : parseInt(level as string)
    if (!Number.isInteger(logger.loglevel)) logger.loglevel = levels.WARN
  },

  set_format(format) {
    logger.format = (format && formats[format.toUpperCase() as keyof typeof formats]) || formats.DEFAULT
  },

  set_timestamps(value) {
    logger.timestamps = !!value
  },

  log(_level, data) {
    const line = data.replace(/\r/g, '\\r').replace(/\n$/, '')
    logger.sink(logger.timestamps ? `${new Date().toISOString()} ${line}` : line)
    return true
  },

  log_if_level(level, key, origin) {
    return function (this: unknown, ...args: unknown[]) {
      if (logger.loglevel < (logger[key] as number)) return false
      let id = this && typeof this === 'object' ? scopeOf(this) : undefined
      let originStr = typeof origin === 'string' ? origin : ((origin as { name?: string })?.name ?? 'core')
      let message = ''
      const fields: Record<string, unknown> = {}
      const frames: string[] = []
      for (const data of args) {
        if (typeof data !== 'object') {
          message += data
          continue
        }
        if (!data) continue
        if (data instanceof Error) {
          const [summary, ...rest] = util.inspect(data).split('\n')
          if (data.message) message += `${message && !message.endsWith(' ') ? ' ' : ''}${summary}`
          frames.push(...rest)
          continue
        }
        const scope = scopeOf(data)
        if (scope) {
          id = scope
        } else if (Object.hasOwn(data, 'name') && typeof (data as { name: unknown }).name === 'string') {
          originStr = (data as { name: string }).name
        } else if (data.constructor === Object && logger.format !== formats.DEFAULT) {
          Object.assign(fields, data)
        } else if (data.constructor === Object) {
          message += `${message.endsWith(' ') || !message ? '' : ' '}${stringify(data as Record<string, unknown>)}`
        } else {
          message += util.inspect(data)
        }
      }
      const store = id === undefined ? logScope.getStore() : undefined
      const lineId = id ?? (store === undefined ? logger.outsideScope : idSlot(store))
      const scoped = id === undefined && (store === undefined || lineId === store.scope)
      // Each stack frame repeats the ID, so a grep for one connection finds the whole trace (00 §3.2.14.5).
      for (const msg of [message.replace(/[\r\n]/g, ' '), ...frames]) {
        logger.log(level, render(level, lineId, scoped, originStr, msg, fields))
      }
      return true
    }
  },

  add_log_methods(object, origin) {
    if (!object || typeof object !== 'object') return
    for (const level of levelNames) {
      const fname = `log${level.toLowerCase()}`
      const o = object as Record<string, unknown>
      if (o[fname]) continue
      o[fname] = logger.log_if_level(level, `LOG${level}`, origin)
    }
  },
}

/** JSON and logfmt keep the v4 field names: `conn_id`/`txn_id` for a session line, `scope` for a process line. */
function idFields(id: string, scoped: boolean): Record<string, string> {
  if (scoped) return { scope: id }
  const dot = id.indexOf('.')
  return dot < 0 ? { conn_id: id } : { conn_id: id.slice(0, dot), txn_id: id }
}

function render(
  level: string,
  id: string,
  scoped: boolean,
  origin: string,
  message: string,
  fields: Record<string, unknown>,
) {
  if (logger.format === formats.JSON)
    return JSON.stringify({ level, ...idFields(id, scoped), origin, message, ...fields })
  if (logger.format === formats.LOGFMT) return stringify({ level, ...idFields(id, scoped), origin, message, ...fields })
  return `[${level}] [${id}] [${origin}] ${message}`
}

for (const level of levelNames) logger[`LOG${level}`] = levelOf[level]

/** Prototype log methods for the compat classes: the instance itself is the scope. */
export function addLogMethods(cls: { prototype: object }, origin: string) {
  for (const level of levelNames) {
    Object.defineProperty(cls.prototype, `log${level.toLowerCase()}`, {
      value: logger.log_if_level(level, `LOG${level}`, origin),
      writable: true,
      configurable: true,
    })
  }
}

/** A console for legacy plugin code: v3's vm sandbox dropped console.log; this routes it to the logger with the ID. */
export function pluginConsole(origin: string) {
  const at = (level: string) => {
    const fn = logger.log_if_level(level, `LOG${level}`, origin)
    return (...args: unknown[]) => void fn(util.format(...args))
  }
  return Object.assign(Object.create(console), {
    log: at('INFO'),
    info: at('INFO'),
    debug: at('DEBUG'),
    warn: at('WARN'),
    error: at('ERROR'),
  })
}
