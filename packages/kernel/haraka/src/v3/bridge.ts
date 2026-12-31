import {
  accept,
  type Decision,
  disconnect,
  type EnhancedStatus,
  PluginError,
  type PluginDefinition,
  type PrioritizedHandler,
  reject,
  type Session,
  tempfail,
} from '#core'
import * as constants from '@haraka/constants'
import { legacyReplyTable } from '@haraka/smtp'

import { hookPriority, watchHooks } from './plugin.ts'
import {
  HookRunner,
  type LegacyHookTarget,
  type LegacyPluginInstance,
  type LegacyResult,
  type LegacyRunnerOptions,
} from './runner.ts'

const { cont, ok, deny, denysoft, denydisconnect, denysoftdisconnect, disconnect: DISCONNECT } = constants

/** The compat Connection a session's legacy hooks run on; the protocol binds it when the session starts. */
const compat = new WeakMap<Session, LegacyHookTarget>()

export function bindCompat(session: Session, connection: LegacyHookTarget): void {
  compat.set(session, connection)
}

const textOf = (msg: unknown, fallback: string): string | readonly string[] => {
  if (typeof msg === 'string' && msg !== '') return msg
  if (Array.isArray(msg)) return msg as string[]
  if (typeof msg === 'object' && msg !== null && typeof (msg as { reply?: unknown }).reply === 'string') {
    return (msg as { reply: string }).reply
  }
  return fallback
}

type Cell = { readonly code: number | null; readonly enhanced?: EnhancedStatus }
const cells = legacyReplyTable as Readonly<Record<string, Readonly<Record<string, Cell>> | undefined>>

/**
 * `{retval, msg}` → Decision, with the code the SMTP session writes for that verdict at that hook, from the reply
 * table: the verdict's cell, else the CONT cell it acts as when that refuses in the same class. A hook without a
 * `<hook>_respond` records 550/450.
 */
export function legacyDecision(hook: string, result: LegacyResult): Decision | undefined {
  const { retval, msg } = result
  const wire = (verdict: string, hard: boolean): { code: number; enhanced: EnhancedStatus } => {
    const own = cells[hook]?.[verdict]
    const cont = cells[hook]?.CONT
    const c =
      own?.code != null ? own : cont?.code != null && cont.code >= 400 && cont.code >= 500 === hard ? cont : undefined
    const code = c?.code ?? (hard ? 550 : 450)
    return { code, enhanced: c?.enhanced ?? (hard ? '5.7.1' : '4.7.1') }
  }
  switch (retval) {
    case ok:
      return typeof msg === 'string' && msg !== '' ? accept(msg) : accept()
    case deny: {
      const { code, enhanced } = wire('DENY', true)
      return reject(code, enhanced, textOf(msg, 'denied'))
    }
    case denysoft: {
      const { code, enhanced } = wire('DENYSOFT', false)
      return tempfail(code, enhanced, textOf(msg, 'temporarily denied'))
    }
    case denydisconnect: {
      const { code, enhanced } = wire('DENYDISCONNECT', true)
      return reject(code, enhanced, textOf(msg, 'denied'), { disconnect: true })
    }
    case denysoftdisconnect: {
      const { code, enhanced } = wire('DENYSOFTDISCONNECT', false)
      return tempfail(code, enhanced, textOf(msg, 'temporarily denied'), { disconnect: true })
    }
    case DISCONNECT:
      return disconnect()
    default:
      return undefined
  }
}

const isPromise = <T>(v: T | Promise<T>): v is Promise<T> => v instanceof Promise

type V3Plugin = LegacyPluginInstance & { readonly hooks: Readonly<Record<string, readonly string[]>> }

/**
 * A v3 plugin's hooks as kernel `prioritized` handlers: one HookRunner per register_hook priority, so the kernel orders
 * them among all plugins as v3 did. `wrap` makes the handler that runs one hook of a runner, or returns undefined for a
 * hook it does not run. With `replan`, a register_hook after this call (from a callback or an async register(), v3
 * #3734) joins its chain and calls `replan`; without it the kernel would keep the chains it already planned.
 */
export function prioritizedHooks(
  plugin: V3Plugin,
  onError: LegacyRunnerOptions['onError'],
  wrap: (hook: string, runner: HookRunner) => PrioritizedHandler['run'] | undefined,
  replan?: () => void,
): Record<string, PrioritizedHandler[]> {
  const runners = new Map<number, HookRunner>()
  const prioritized: Record<string, PrioritizedHandler[]> = {}
  const add = (hook: string, method: string): boolean => {
    const priority = hookPriority(plugin, hook, method)
    let runner = runners.get(priority)
    if (runner === undefined) {
      runner = new HookRunner({ onError })
      runners.set(priority, runner)
    }
    if (runner.chain(hook).length === 0) {
      const run = wrap(hook, runner)
      if (run === undefined) return false
      prioritized[hook] ??= []
      prioritized[hook].push({ priority, run })
    }
    runner.register(hook, plugin, method)
    return true
  }
  for (const [hook, methods] of Object.entries(plugin.hooks)) for (const method of methods) add(hook, method)
  if (replan !== undefined)
    watchHooks(plugin, (hook, method) => {
      if (add(hook, method)) replan()
    })
  return prioritized
}

/**
 * A loaded v3 plugin as a kernel definition. Its hooks run at their register_hook priority, so legacy and native plugins
 * interleave as in v3: by priority (native hooks at 0), then config/plugins order (00 §5.1). Each hook runs the plugin's
 * methods of one priority through the faithful runner on the session's compat Connection; a crash under
 * on_error=tempfail is rethrown as a PluginError, so the kernel records and answers it like a native one. The runner's
 * own timer keeps v3's per-plugin `timeout`. Pass `replan` (`() => kernel.replan()`) to run a register_hook made after
 * this call.
 */
export function legacyDefinition(
  plugin: V3Plugin,
  onError: () => 'tempfail' | 'continue' = () => 'tempfail',
  replan?: () => void,
): PluginDefinition<Record<string, never>> {
  const prioritized = prioritizedHooks(
    plugin,
    onError,
    (hook, runner) =>
      (ctx: { session: Session | null }, ...args: unknown[]) => {
        const conn = ctx.session === null ? undefined : compat.get(ctx.session)
        if (conn === undefined) throw new Error(`${plugin.name}: no compat connection bound to this session`)
        const settle = (r: LegacyResult | null) => {
          if (r === null || r.retval === cont) return undefined
          if (r.failure === 'throw' || r.failure === 'reject') throw new PluginError(plugin.name, hook, r.failure)
          return legacyDecision(hook, r)
        }
        const r = runner.run(hook, conn, args.length > 1 ? args : args[0])
        return isPromise(r) ? r.then(settle) : settle(r)
      },
    replan,
  )
  return { kind: 'plugin', name: plugin.name, prioritized }
}
