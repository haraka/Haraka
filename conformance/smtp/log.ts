import type { LogContext, LogFields, Logger, LogLevel } from '@haraka/core'

const LEVELS: readonly LogLevel[] = [
  'data',
  'protocol',
  'debug',
  'info',
  'notice',
  'warn',
  'error',
  'crit',
  'alert',
  'emerg',
]

const idOf = (c: LogContext): string => c.txn_id ?? c.conn_id ?? c.queue_id ?? (c.scope ? c.scope : '-')

/**
 * A v3-format text logger (`[LEVEL] [<id>] [origin] message`, 00 §3.2.14) over a write function. Every physical
 * line of a multi-line message or stack repeats the id. For the conformance servers and tests; the real logger is
 * the kernel's.
 */
export function textLogger(write: (line: string) => void, context: LogContext, level: LogLevel = 'info'): Logger {
  const state = { threshold: LEVELS.indexOf(level) }
  const make = (ctx: LogContext): Logger => {
    const emit = (lvl: LogLevel) => (msg: string, fields?: LogFields | Error) => {
      if (LEVELS.indexOf(lvl) < state.threshold) return
      let text = msg
      if (fields instanceof Error) text += `\n${fields.stack ?? fields.message}`
      else if (fields)
        text += ` ${Object.entries(fields)
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(' ')}`
      const head = `[${lvl.toUpperCase()}] [${idOf(ctx)}] [${ctx.origin ?? 'core'}]`
      for (const line of text.split('\n')) write(`${head} ${line}\n`)
    }
    const logger: Logger = {
      context: ctx,
      child: (more) => make({ ...ctx, ...more }),
      isLevelEnabled: (lvl) => LEVELS.indexOf(lvl) >= state.threshold,
      setLevel: (lvl) => {
        state.threshold = LEVELS.indexOf(lvl)
      },
      data: emit('data'),
      protocol: emit('protocol'),
      debug: emit('debug'),
      info: emit('info'),
      notice: emit('notice'),
      warn: emit('warn'),
      error: emit('error'),
      crit: emit('crit'),
      alert: emit('alert'),
      emerg: emit('emerg'),
    }
    return logger
  }
  return make(context)
}
