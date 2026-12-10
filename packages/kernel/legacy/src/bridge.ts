import {
  accept,
  type Decision,
  disconnect,
  type EnhancedStatus,
  PluginError,
  type PluginDefinition,
  reject,
  type Session,
  tempfail,
} from '@haraka/core'
import * as constants from '@haraka/constants'

import { HookRunner, type LegacyHookTarget, type LegacyPluginInstance, type LegacyResult } from './runner.ts'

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

const DATA_PHASES = new Set(['data', 'data_post', 'queue', 'queue_outbound'])

/**
 * `{retval, msg}` → Decision with v3's default codes: DENY 550 (554 at connect and data), DENYSOFT 450 (451 from DATA
 * on), the DISCONNECT variants closing. The per-phase oddities (01 §2.5) belong to the reply table, which the SMTP
 * stage applies to the legacy verdict itself; this mapping is what the kernel records.
 */
export function legacyDecision(hook: string, result: LegacyResult): Decision | undefined {
  const { retval, msg } = result
  const late = DATA_PHASES.has(hook)
  const hard = hook === 'connect' || late ? 554 : 550
  const soft = late ? 451 : 450
  const enh = (code: number): EnhancedStatus => (code >= 500 ? '5.7.1' : '4.7.1')
  switch (retval) {
    case ok:
      return typeof msg === 'string' && msg !== '' ? accept(msg) : accept()
    case deny:
      return reject(hard, enh(hard), textOf(msg, 'denied'))
    case denysoft:
      return tempfail(soft, enh(soft), textOf(msg, 'temporarily denied'))
    case denydisconnect:
      return reject(hard, enh(hard), textOf(msg, 'denied'), { disconnect: true })
    case denysoftdisconnect:
      return tempfail(421, '4.7.1', textOf(msg, 'temporarily denied'), { disconnect: true })
    case DISCONNECT:
      return disconnect()
    default:
      return undefined
  }
}

const isPromise = <T>(v: T | Promise<T>): v is Promise<T> => v instanceof Promise

/**
 * A loaded v3 plugin as a kernel definition, so legacy and native plugins interleave in config/plugins order (00 §5.1).
 * Each hook runs the plugin's registered methods through the faithful runner on the session's compat Connection; a
 * crash under on_error=tempfail is rethrown as a PluginError, so the kernel records and answers it like a native one.
 * The runner's own timer keeps v3's per-plugin `timeout`.
 */
export function legacyDefinition(
  plugin: LegacyPluginInstance & { readonly hooks: Readonly<Record<string, readonly string[]>> },
  onError: () => 'tempfail' | 'continue' = () => 'tempfail',
): PluginDefinition<Record<string, never>> {
  const runner = new HookRunner({ onError })
  const hooks: Record<string, (ctx: { session: Session | null }, ...args: unknown[]) => unknown> = {}
  for (const [hook, methods] of Object.entries(plugin.hooks)) {
    for (const method of methods) runner.register(hook, plugin, method)
    hooks[hook] = (ctx, ...args) => {
      const conn = ctx.session === null ? undefined : compat.get(ctx.session)
      if (conn === undefined) throw new Error(`${plugin.name}: no compat connection bound to this session`)
      const settle = (r: LegacyResult | null) => {
        if (r === null || r.retval === cont) return undefined
        if (r.failure === 'throw' || r.failure === 'reject') throw new PluginError(plugin.name, hook, r.failure)
        return legacyDecision(hook, r)
      }
      const r = runner.run(hook, conn, args.length > 1 ? args : args[0])
      return isPromise(r) ? r.then(settle) : settle(r)
    }
  }
  return { kind: 'plugin', name: plugin.name, hooks: hooks as never }
}
