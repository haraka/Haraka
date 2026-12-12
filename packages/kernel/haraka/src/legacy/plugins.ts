// biome-ignore-all lint/suspicious/noExplicitAny: v3 plugin objects are untyped
import type { Action, Decision, PluginBinding, PluginDefinition, PrioritizedHandler, Session, Transaction } from '#core'
import { PluginError } from '#core'
import {
  type AddressShape,
  HookRunner,
  hmailFor,
  hookPriority,
  type LegacyHookTarget,
  type LegacyResult,
  legacyDecision,
  Plugin,
  watchHooks,
} from '#v3'
import type { DeliveryAttempt } from '#queue'
import * as constants from '@haraka/constants'
import { type V3Signature, type V3Target, v3Hooks } from './hooks.ts'

const { cont, ok } = constants

/** The verdict behind each decision a legacy plugin returned; the reply mapper reads it (01 §2.5 table). */
export const legacyVerdicts = new WeakMap<object, LegacyResult>()

/** A loaded v3 plugin as the runner needs it. */
export interface LegacyPlugin {
  readonly name: string
  timeout: number
  readonly hooks: Record<string, string[]>
  readonly address_shape: AddressShape
  [method: string]: unknown
}

/**
 * Loads a v3 plugin the way plugins.js does: compile, `register()`, then every `hook_<name>` method (plugins.js
 * `_register_plugin`). The install root (`HARAKA`) decides where `plugins/`, `node_modules/` and `config/` are.
 * `timeout` (seconds) replaces v3's `plugin_timeout` file and 30 s default.
 */
export function loadLegacyPlugin(name: string, timeout?: number): LegacyPlugin {
  const plugin = new Plugin(name, timeout) as unknown as LegacyPlugin & {
    register(): void
    register_hook(h: string, m: string): void
  }
  plugin.register()
  for (const method in plugin) {
    const hook = /^hook_(\w+)\b/.exec(method)?.[1]
    if (hook !== undefined && !(plugin.hooks[hook] ?? []).includes(method)) plugin.register_hook(hook, method)
  }
  return plugin
}

/** What the wrapper needs to know about each hook of the composed map. */
export interface LegacyHookInfo {
  readonly kind: 'decide' | 'provide' | 'transform' | 'lifecycle' | 'observe'
  readonly decisions?: readonly Action[]
}

/** The compat objects a session's legacy hooks run on; the SMTP session binds them when it starts. */
export interface CompatBinding {
  readonly connection: LegacyHookTarget & Record<string, any>
}

const compat = new WeakMap<object, CompatBinding['connection']>()

export function bindLegacy(target: Session | object, binding: CompatBinding): void {
  compat.set(target, binding.connection)
}

type Ctx = {
  readonly session?: Session | null
  readonly txn?: Transaction | null
  readonly server?: object | null
  readonly delivery?: DeliveryAttempt
}

/** A receipt for v3 `queue`/`queue_outbound` OK: the plugin's msg becomes the 250 text (connection.js queue_msg). */
const receipt = (conn: Record<string, any>, msg: unknown) => ({
  id: String(conn.transaction.uuid),
  ...(typeof msg === 'string' && msg !== '' ? { text: msg } : {}),
})

/**
 * A v3 plugin as one kernel definition (00 §5.1). Its hooks run at their register_hook priority, so legacy and native
 * plugins interleave as in v3: by priority, then config/plugins order. Each hook runs the plugin's methods of one
 * priority through the faithful v3 runner on the compat object v3 passed (`v3Hooks`). The verdict is kept beside the
 * decision so the SMTP session answers with the v3 reply table, oddities included. A crash under on_error=tempfail is
 * rethrown as a PluginError so the kernel answers it like a native crash. A register_hook after load (from a callback
 * or an async register(), v3 #3734) joins its chain and calls `replan`.
 */
export function legacyPluginDefinition(
  plugin: LegacyPlugin,
  table: Readonly<Record<string, LegacyHookInfo>>,
  binding: PluginBinding,
  replan: () => void,
): PluginDefinition<Record<string, never>> {
  const onError = () => binding.on_error ?? 'tempfail'
  if (binding.timeout_ms !== undefined) plugin.timeout = binding.timeout_ms / 1000
  const signatures = v3Hooks(legacyVerdicts)
  const runners = new Map<number, HookRunner>()
  const prioritized: Record<string, PrioritizedHandler[]> = {}

  const handler = (hook: string, info: LegacyHookInfo, sig: V3Signature, runner: HookRunner) => {
    const allowed = new Set(info.decisions ?? [])
    // v3 `capabilities` edits connection.capabilities in place; `route` answers with its changes
    const editsCapabilities = info.kind === 'transform' && sig.answer === undefined
    const settle = (r: LegacyResult | null, on: Record<string, any>, args: readonly unknown[]): unknown => {
      if (r?.failure !== undefined) throw new PluginError(plugin.name, hook, r.failure)
      if (editsCapabilities) return on.capabilities
      if (r === null || r.retval === cont) return undefined
      if (info.kind === 'lifecycle' || info.kind === 'observe') return undefined
      const answer = sig.answer
        ? sig.answer(r, args)
        : info.kind === 'provide' && r.retval === ok
          ? provided(hook, on, r.msg)
          : hook === 'unrecognized_command' && r.retval === ok
            ? ({ action: 'reply', reply: { code: 0, lines: [] } } as Decision)
            : legacyDecision(hook, r)
      if (!isDecision(answer)) return answer
      const decision = answer
      // A verdict the hook cannot carry natively (`OK` on noop) keeps the chain going; the table gives it no reply of its own.
      if (!allowed.has(decision.action)) return undefined
      legacyVerdicts.set(decision, r)
      return decision
    }
    return (ctx: Ctx, ...args: unknown[]) => {
      const on = targetOf(sig.on, ctx, plugin.address_shape)
      if (on === undefined) throw new Error(`${plugin.name}: no v3 ${sig.on} for ${hook} in this context`)
      if (sig.done?.(args)) return undefined
      if (editsCapabilities) on.capabilities = [...(args[0] as string[])]
      // Observe hooks run after the reply, possibly beside the next phase: a child view keeps their chain state apart.
      const target = info.kind === 'observe' ? Object.create(on) : on
      const r = runner.run(hook, target, sig.params(args, on, plugin.address_shape))
      return r instanceof Promise ? r.then((x) => settle(x, on, args)) : settle(r, on, args)
    }
  }

  /** False for a hook outside v3.4.2's (not wrapped). */
  const add = (hook: string, method: string): boolean => {
    const info = table[hook]
    const sig = signatures[hook]
    if (info === undefined || sig === undefined) return false
    const priority = hookPriority(plugin, hook, method)
    let runner = runners.get(priority)
    if (runner === undefined) {
      runner = new HookRunner({ onError })
      runners.set(priority, runner)
    }
    if (runner.chain(hook).length === 0) {
      prioritized[hook] ??= []
      prioritized[hook].push({ priority, run: handler(hook, info, sig, runner) })
    }
    runner.register(hook, plugin as never, method)
    return true
  }
  for (const [hook, methods] of Object.entries(plugin.hooks)) for (const method of methods) add(hook, method)
  watchHooks(plugin, (hook, method) => {
    if (add(hook, method)) replan()
  })

  return {
    kind: 'plugin',
    name: plugin.name,
    prioritized,
    // v3's timeout (0: none) is the kernel deadline of this plugin's hooks too, not only of each method call
    ...(plugin.timeout > 0 ? { timeout_ms: plugin.timeout * 1000 } : {}),
    ...(typeof plugin.shutdown === 'function'
      ? {
          setup(api) {
            api.onShutdown(async () => {
              await (plugin.shutdown as () => unknown)()
            })
          },
        }
      : {}),
  }
}

const isDecision = (v: unknown): v is Decision =>
  typeof v === 'object' && v !== null && typeof (v as { action?: unknown }).action === 'string'

/** What a v3 `provide` hook's OK gives: a queue receipt, or the rDNS name. */
function provided(hook: string, on: Record<string, any>, msg: unknown): unknown {
  if (hook === 'queue' || hook === 'queue_outbound') return receipt(on, msg)
  if (hook === 'lookup_rdns') return msg
  return undefined
}

/** The compat object a v3 hook runs on, from the context the kernel runs it in. */
function targetOf(kind: V3Target, ctx: Ctx, shape: AddressShape): Record<string, any> | undefined {
  if (kind === 'hmail') return ctx.delivery ? (hmailFor(ctx.delivery, shape) as never) : undefined
  // a generated message's transaction has no session: its compat connection is bound to the transaction
  const key = kind === 'server' ? ctx.server : (ctx.session ?? ctx.txn)
  return key ? compat.get(key) : undefined
}
