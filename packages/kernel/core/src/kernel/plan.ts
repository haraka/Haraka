import type { Action } from '../decision.ts'
import { DEFAULT_ON_ERROR, type OnError } from '../error-policy.ts'
import { HarakaError } from '../errors.ts'
import type { HookKind } from '../hooks.ts'
import type { PluginName } from '../ids.ts'
import type { AnyPluginDefinition, CheckWhen } from '../plugin.ts'
import type { ChainPlan, PluginBinding, ResolvedScope } from '../scope.ts'
import type { ContextEntry, ContextSpec, ContextView } from './context.ts'
import { type CompiledRule, compileRules } from './policy.ts'
import { bindingApplies } from './scope.ts'

/** The runtime facts about one hook of the composed map; the types carry the rest. */
export interface HookInfo<T = never> {
  readonly kind: Exclude<HookKind, 'check'>
  readonly context: ContextSpec<T>
  /** Decisions a handler may return; omitted = any. `continue` is always allowed. */
  readonly decisions?: readonly Action[]
  /** A crash or timeout under on_error=tempfail closes the session: 421 instead of 451 (connect-time hooks). */
  readonly crashCloses?: boolean
  /** The phase deadline; defaults to the kernel's. */
  readonly deadlineMs?: number
}

/** One `config/plugins` binding with its loaded definition. */
export interface KernelPlugin {
  readonly binding: PluginBinding
  readonly definition: AnyPluginDefinition
  /** The binding's config snapshot; the loader assigns a new one on each swap. Read once per handler call. */
  config: unknown
  /** The operator's `[policy]` rules (`finding=value` → action), applied over the check's `defaults`. */
  readonly rules?: Readonly<Record<string, string>>
}

/** Resolves a check's `needs` key from the phase; `undefined` = not available yet, so the check is skipped. */
export type NeedResolver = (view: ContextView) => unknown

// biome-ignore lint/complexity/noBannedTypes: handlers of every hook kind share one call path
export type AnyHandler = Function

export interface Entry extends ContextEntry {
  readonly plugin: KernelPlugin
  readonly kind: 'hook' | 'check' | 'policy'
  readonly fn: AnyHandler
  readonly onError: OnError
  /** 0 = only the phase deadline applies. */
  readonly timeoutMs: number
  readonly needs: readonly (readonly [string, string, NeedResolver])[]
  readonly when: CheckWhen | ((ctx: unknown) => boolean) | undefined
  readonly rules: ReadonlyMap<string, CompiledRule>
  readonly policy: AnyHandler | undefined
}

export interface Plan {
  readonly entries: readonly Entry[]
  readonly policies: readonly Entry[]
  readonly hasChecks: boolean
  /** Enter the log scope for this phase: some entry may log without a context (legacy, or a plugin with setup). */
  readonly needsScope: boolean
}

export const EMPTY_PLAN: Plan = Object.freeze({ entries: [], policies: [], hasChecks: false, needsScope: false })

const NO_RULES: ReadonlyMap<string, CompiledRule> = new Map()

const lastSegment = (key: string): string => key.slice(key.lastIndexOf('.') + 1)

export function makeEntry(
  plugin: KernelPlugin,
  kind: Entry['kind'],
  fn: AnyHandler,
  needs: Readonly<Record<string, NeedResolver>>,
): Entry {
  const def = plugin.definition
  const name = def.name as PluginName
  const check = def.kind === 'check' ? def : undefined
  const resolved = (check?.needs ?? []).map((key: string) => {
    const resolve = needs[key]
    if (resolve === undefined)
      throw new HarakaError('CHECK_NEED_UNKNOWN', `${name} needs '${key}', which nothing provides`)
    return [key, lastSegment(key), resolve] as const
  })
  return {
    plugin,
    kind,
    fn,
    name,
    info: Object.freeze({ name, binding: plugin.binding }),
    onError: plugin.binding.on_error ?? def.on_error ?? DEFAULT_ON_ERROR,
    timeoutMs: plugin.binding.timeout_ms ?? def.timeout_ms ?? 0,
    needs: resolved,
    when: check?.when as Entry['when'],
    rules:
      check === undefined
        ? NO_RULES
        : compileRules(name, check.defaults as Readonly<Record<string, string>> | undefined, plugin.rules),
    policy: check?.policy,
  }
}

/** The chain for one hook and scope, in config/plugins order: hook handlers and checks, then phase policies. */
export function planChain(
  hook: string,
  scope: ResolvedScope,
  plugins: readonly KernelPlugin[],
  needs: Readonly<Record<string, NeedResolver>>,
): Plan {
  const entries: Entry[] = []
  const policies: Entry[] = []
  let needsScope = false
  for (const plugin of plugins) {
    if (!bindingApplies(plugin.binding, scope)) continue
    const def = plugin.definition
    let entry: Entry | undefined
    if (def.kind === 'plugin') {
      const fn = (def.hooks as Record<string, AnyHandler | undefined> | undefined)?.[hook]
      if (fn !== undefined) entry = makeEntry(plugin, 'hook', fn, needs)
    } else if (def.kind === 'check') {
      if (def.phase === hook) entry = makeEntry(plugin, 'check', def.run, needs)
    } else if (def.phases.includes(hook)) {
      policies.push(makeEntry(plugin, 'policy', def.decide, needs))
      continue
    }
    if (entry === undefined) continue
    entries.push(entry)
    if (plugin.binding.legacy || def.setup !== undefined) needsScope = true
  }
  if (entries.length === 0 && policies.length === 0) return EMPTY_PLAN
  return { entries, policies, hasChecks: entries.some((e) => e.kind === 'check'), needsScope }
}

export function toChainPlan(hook: string, scope: ResolvedScope, plan: Plan): ChainPlan {
  return {
    hook,
    scope,
    entries: [...plan.entries, ...plan.policies].map((e) => ({
      plugin: e.name,
      legacy: e.plugin.binding.legacy,
      binding: e.plugin.binding,
    })),
  }
}

/** Plugins in config/plugins order. */
export const byPosition = (plugins: readonly KernelPlugin[]): KernelPlugin[] =>
  [...plugins].sort((a, b) => a.binding.position - b.binding.position)
