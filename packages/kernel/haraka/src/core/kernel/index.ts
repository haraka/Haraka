import { type RecordedDecision, type Tempfail, tempfail } from '../decision.ts'
import { diagnosticChannel } from '../diagnostics-publish.ts'
import { type AbortCode, AbortError, type PluginFailure } from '../errors.ts'
import type {
  DecideHookName,
  HookArgs,
  HookMapShape,
  HookName,
  HookTarget,
  HookValue,
  LifecycleHookName,
  ObserveHookName,
  ProvideHookName,
  TransformHookName,
} from '../hooks.ts'
import type { PluginName } from '../ids.ts'
import type { DecideOutcome, HookKernel, LifecycleOutcome, ProvideOutcome, TransformOutcome } from '../kernel.ts'
import type { Logger } from '../log.ts'
import type { Findings, FindingsView } from '../plugin.ts'
import type { ChainPlan, ResolvedScope } from '../scope.ts'
import { type Counter, metricsServiceRef, type Services } from '../services.ts'
import type { MaybePromise } from '../util.ts'
import { type ContextPhase, type ContextView, HookContext } from './context.ts'
import {
  DecidePhase,
  type DenyResult,
  type FindingsStore,
  LifecyclePhase,
  type Phase,
  type PhaseHost,
  ValuePhase,
} from './phase.ts'
import {
  byPosition,
  EMPTY_PLAN,
  type Entry,
  type HookInfo,
  type KernelPlugin,
  type NeedResolver,
  type Plan,
  planChain,
  toChainPlan,
} from './plan.ts'
import { findingRef } from './policy.ts'
import { bindingApplies, resolveScope, SERVER_SCOPE } from './scope.ts'

export type { ContextSpec, ContextView } from './context.ts'
export { HookContext, serverContext, sessionContext, transactionContext } from './context.ts'
export type { HookInfo, KernelPlugin, NeedResolver } from './plan.ts'
export { scopeProblem } from './plan.ts'
export { compileRule, findingMembers } from './policy.ts'
export { resolveScope, SERVER_SCOPE, type ScopeParts } from './scope.ts'

/** The runtime half of a hook map: kind, context and allowed decisions of every hook (the types carry the rest). */
export type HookTable<H> = { readonly [N in HookName<H>]: HookInfo<HookTarget<H, N>> }

export interface KernelOptions<H> {
  readonly hooks: HookTable<H>
  /** Every binding of config/plugins with its definition; order is `binding.position`. */
  readonly plugins: readonly KernelPlugin[]
  readonly services: Services
  /** The process logger (scope `worker:<n>`); phase lines bind the session ids onto it. */
  readonly log: Logger
  /** Phase deadline; 30 s by default, as v3's plugin timeout. */
  readonly deadlineMs?: number
  /** Need resolvers added to (or replacing) the core ones: `remote.ip`, `helo`, `envelope.mailFrom`, ... */
  readonly needs?: Readonly<Record<string, NeedResolver>>
  /** The crash reply under on_error=tempfail (decisions-needed #13). */
  readonly crashReply?: (hook: string, closes: boolean) => Tempfail
  /** The decide hook that sees every refusal and may override it with `accept` (SMTP: `deny`). */
  readonly denyHook?: string
  /** Drain or shutdown: aborts every running hook's `ctx.signal` with ABORT_DRAIN. */
  readonly signal?: AbortSignal
  /** Listener names whose chains are flattened at boot; other scopes are flattened on first use. */
  readonly listeners?: readonly string[]
}

const absent = <T>(v: T | null | undefined): T | undefined => (v === null ? undefined : v)

/** Needs every protocol shares; the composed needs map types them (`SmtpNeeds`, `MimeNeeds`). */
export const coreNeeds: Readonly<Record<string, NeedResolver>> = {
  'remote.ip': (v) => v.session?.remote.ip,
  'remote.host': (v) => v.session?.remote.host,
  helo: (v) => v.session?.hello?.host,
  tls: (v) => v.session?.tls,
  auth: (v) => v.session?.auth,
  'envelope.mailFrom': (v) => absent(v.txn?.mailFrom),
  'envelope.rcpts': (v) => v.txn?.rcpts,
  headers: (v) => v.txn?.headers,
  body: (v) => absent(v.txn?.body),
}

export const defaultCrashReply = (_hook: string, closes: boolean): Tempfail =>
  closes
    ? tempfail(421, '4.3.0', 'Temporary failure, closing connection', { disconnect: true })
    : tempfail(451, '4.3.0', 'Temporary failure, try again later')

const errorChannel = diagnosticChannel('haraka:plugin:error')

function findingsStore(): FindingsStore {
  const map = new Map<PluginName, Findings>()
  const view: FindingsView = {
    of: <F extends Findings>(check: unknown) =>
      map.get((typeof check === 'string' ? check : (check as { name: string }).name) as PluginName) as
        | Partial<F>
        | undefined,
    all: () => map,
    refs: () =>
      [...map].flatMap(([check, f]) => Object.entries(f).map(([key, value]) => findingRef(check, key, value))),
  }
  return { map, view }
}

const EMPTY_FINDINGS = findingsStore().view

/** A context for observe handlers: they run after the reply, so nothing aborts their signal but the handler's own. */
class ObserveRun implements ContextPhase {
  readonly view: ContextView
  readonly services: Services
  readonly log: Logger
  constructor(view: ContextView, services: Services, log: Logger) {
    this.view = view
    this.services = services
    this.log = log
  }
  signalFor(ctx: HookContext): AbortSignal {
    ctx.controller ??= new AbortController()
    return ctx.controller.signal
  }
}

interface ScopePlans {
  readonly scope: ResolvedScope
  readonly plans: Map<string, Plan>
}

/** The hook kernel (00 §4.1): six kinds over a composed hook map, chains flattened per scope. */
export class Kernel<H extends HookMapShape<H>> implements HookKernel<H> {
  readonly #hooks: Readonly<Record<string, HookInfo<unknown>>>
  readonly #plugins: readonly KernelPlugin[]
  readonly #needs: Readonly<Record<string, NeedResolver>>
  #byScope = new WeakMap<ResolvedScope, ScopePlans>()
  readonly #byKey = new Map<string, ScopePlans>()
  readonly #findings = new WeakMap<object, FindingsStore>()
  readonly #live = new Map<object, Set<Phase>>()
  readonly #host: PhaseHost
  readonly #denyHook: string | undefined
  readonly services: Services
  readonly log: Logger
  #errors: Counter | undefined

  constructor(options: KernelOptions<H>) {
    this.#hooks = options.hooks as Readonly<Record<string, HookInfo<unknown>>>
    this.#plugins = byPosition(options.plugins)
    this.#needs = { ...coreNeeds, ...options.needs }
    this.services = options.services
    this.log = options.log
    const deny = options.denyHook ?? 'deny'
    this.#denyHook = deny in this.#hooks ? deny : undefined
    const crashReply = options.crashReply ?? defaultCrashReply
    this.#host = {
      services: this.services,
      log: this.log,
      deadlineMs: options.deadlineMs ?? 30_000,
      crashReply,
      findings: (view) => this.#findingsFor(view),
      deny: (view, denied) => this.#deny(view, denied),
      failed: (entry, hook, failure, error, view) => this.#failed(entry, hook, failure, error, view, 'crit'),
      track: (phase, on) => this.#track(phase, on),
    }
    options.signal?.addEventListener('abort', () => this.#drain(), { once: true })
    for (const scope of [SERVER_SCOPE, ...(options.listeners ?? []).map((listener) => resolveScope({ listener }))]) {
      for (const hook of Object.keys(this.#hooks)) this.#plan(hook, scope)
    }
  }

  #plan(hook: string, scope: ResolvedScope): Plan {
    let entry = this.#byScope.get(scope)
    if (entry === undefined) {
      // keyed by the bindings that apply, not the scope: one entry per account or domain would grow without bound
      const key = this.#plugins
        .filter((p) => bindingApplies(p.binding, scope))
        .map((p) => p.binding.position)
        .join(',')
      entry = this.#byKey.get(key)
      if (entry === undefined) {
        entry = { scope, plans: new Map() }
        this.#byKey.set(key, entry)
      }
      this.#byScope.set(scope, entry)
    }
    let plan = entry.plans.get(hook)
    if (plan === undefined) {
      plan = planChain(hook, entry.scope, this.#plugins, this.#needs)
      entry.plans.set(hook, plan)
    }
    return plan
  }

  /** Drops every chain; each is planned again from the definitions when next run (a v3 plugin's late register_hook). */
  replan(): void {
    this.#byScope = new WeakMap()
    this.#byKey.clear()
  }

  #findingsFor(view: ContextView): FindingsStore {
    const key = view.txn ?? view.key
    let store = this.#findings.get(key)
    if (store === undefined) {
      store = findingsStore()
      this.#findings.set(key, store)
    }
    return store
  }

  #deny(view: ContextView, denied: RecordedDecision): DenyResult {
    const hook = this.#denyHook
    if (hook === undefined || view.session === null) return undefined
    const info = this.#hooks[hook] as HookInfo<unknown>
    const denyView = info.context.view(view.session)
    const plan = this.#plan(hook, denyView.scope)
    if (plan === EMPTY_PLAN) return undefined
    const phase = new DecidePhase(this.#host, hook, info, plan, denyView, [denied])
    const r = phase.start()
    const accepted = (o: { decision: unknown; decidedBy: { plugin: string } | null }) => {
      if (o.decision === undefined) return false
      this.log
        .child({ ...view.logContext, origin: 'core' })
        .info(`${denied.decidedBy.plugin} ${denied.decision.action} overridden by ${o.decidedBy?.plugin} in ${hook}`)
      return true
    }
    return r instanceof Promise ? { promise: r.then(accepted), phase } : accepted(r)
  }

  #failed(
    entry: Entry,
    hook: string,
    failure: PluginFailure,
    error: unknown,
    view: ContextView,
    level: 'crit' | 'error',
  ): void {
    const note = entry.onError === 'continue' && level === 'crit' ? ' (on_error=continue)' : ''
    this.log
      .child({ ...view.logContext, origin: entry.name })
      [level](`plugin ${entry.name} ${failure} in hook ${hook}${note}`, error instanceof Error ? error : undefined)
    this.#errors ??= this.services
      .find(metricsServiceRef)
      ?.counter('plugin_errors_total', 'Plugin crashes, timeouts and invalid returns', ['plugin', 'hook', 'failure'])
    this.#errors?.inc({ plugin: entry.name, hook, failure })
    if (errorChannel.hasSubscribers)
      errorChannel.publish({
        hook,
        plugin: entry.name,
        error,
        session: view.session ? view.session.id : null,
        txn: view.txn ? view.txn.id : null,
      })
  }

  #track(phase: Phase, on: boolean): void {
    const key = phase.view.key
    let set = this.#live.get(key)
    if (on) {
      if (set === undefined) {
        set = new Set()
        this.#live.set(key, set)
      }
      set.add(phase)
      return
    }
    set?.delete(phase)
    if (set?.size === 0) this.#live.delete(key)
  }

  #drain(): void {
    const reason = new AbortError('ABORT_DRAIN', 'server is draining')
    for (const set of this.#live.values()) for (const phase of set) phase.abort(reason, false)
  }

  /**
   * The client went away (or the session must stop): every running phase of `key` (the session, or the server info)
   * aborts its handlers' signals and resolves at once with no decision.
   */
  abort(key: object, code: AbortCode = 'ABORT_DISCONNECT'): void {
    const set = this.#live.get(key)
    if (set === undefined) return
    const reason = new AbortError(code, 'session aborted')
    for (const phase of set) phase.abort(reason, true)
  }

  #view(hook: string, target: unknown): { info: HookInfo<unknown>; view: ContextView; plan: Plan } {
    const info = this.#hooks[hook] as HookInfo<unknown>
    const view = info.context.view(target)
    return { info, view, plan: this.#plan(hook, view.scope) }
  }

  /** True when a plugin handles `hook` for `target`: a caller can skip preparing arguments no handler would get. */
  handles(hook: keyof H & string, target: unknown): boolean {
    return this.#view(hook, target).plan !== EMPTY_PLAN
  }

  decide<N extends DecideHookName<H>>(
    hook: N,
    target: HookTarget<H, N>,
    ...args: HookArgs<H, N>
  ): MaybePromise<DecideOutcome<H, N>> {
    const { info, view, plan } = this.#view(hook, target)
    if (plan === EMPTY_PLAN) return { decision: undefined, decidedBy: null, findings: EMPTY_FINDINGS }
    return new DecidePhase(this.#host, hook, info, plan, view, args as readonly unknown[]).start() as MaybePromise<
      DecideOutcome<H, N>
    >
  }

  provide<N extends ProvideHookName<H>>(
    hook: N,
    target: HookTarget<H, N>,
    ...args: HookArgs<H, N>
  ): MaybePromise<ProvideOutcome<H, N>> {
    const { info, view, plan } = this.#view(hook, target)
    if (plan === EMPTY_PLAN) return { value: undefined, decision: undefined, decidedBy: null }
    return new ValuePhase(
      this.#host,
      hook,
      info,
      plan,
      view,
      args as readonly unknown[],
      undefined,
    ).start() as MaybePromise<ProvideOutcome<H, N>>
  }

  transform<N extends TransformHookName<H>>(
    hook: N,
    target: HookTarget<H, N>,
    value: HookValue<H, N>,
    ...args: HookArgs<H, N>
  ): MaybePromise<TransformOutcome<H, N>> {
    const { info, view, plan } = this.#view(hook, target)
    if (plan === EMPTY_PLAN) return { value, decision: undefined, decidedBy: null }
    return new ValuePhase(
      this.#host,
      hook,
      info,
      plan,
      view,
      args as readonly unknown[],
      value,
    ).start() as MaybePromise<TransformOutcome<H, N>>
  }

  lifecycle<N extends LifecycleHookName<H>>(
    hook: N,
    target: HookTarget<H, N>,
    ...args: HookArgs<H, N>
  ): MaybePromise<LifecycleOutcome> {
    const { info, view, plan } = this.#view(hook, target)
    if (plan === EMPTY_PLAN) return { failure: null, decision: undefined, decidedBy: null }
    return new LifecyclePhase(this.#host, hook, info, plan, view, args as readonly unknown[]).start()
  }

  /**
   * Handlers run in a microtask, after the caller has written its reply. The result settles once every handler has
   * settled or the hook's deadline has passed (a handler's own `timeout_ms` extends it); it never rejects, a failing
   * handler is only logged. A caller that needs the observers done before its next step awaits it; there is nothing to
   * await when no handler applies.
   */
  observe<N extends ObserveHookName<H>>(
    hook: N,
    target: HookTarget<H, N>,
    ...args: HookArgs<H, N>
  ): MaybePromise<void> {
    const { info, view, plan } = this.#view(hook, target)
    if (plan === EMPTY_PLAN) return
    return new Promise<void>((settled) =>
      queueMicrotask(() => {
        const run = new ObserveRun(view, this.services, this.log)
        const running: Promise<unknown>[] = []
        let waitMs = info.deadlineMs ?? this.#host.deadlineMs
        for (const entry of plan.entries) {
          waitMs = Math.max(waitMs, entry.timeoutMs)
          const failed = (err: unknown, failure: PluginFailure) =>
            this.#failed(entry, hook, failure, err, view, 'error')
          try {
            const r = entry.fn(new HookContext(run, entry), ...args)
            if (r instanceof Promise) running.push(r.then(undefined, (err: unknown) => failed(err, 'reject')))
          } catch (err) {
            failed(err, 'throw')
          }
        }
        if (running.length === 0) return settled()
        const timer = setTimeout(() => {
          this.log
            .child({ ...view.logContext, origin: 'core' })
            .warn(`${hook} observers still running after ${waitMs} ms: not waited for`)
          settled()
        }, waitMs)
        timer.unref()
        void Promise.all(running).then(() => {
          clearTimeout(timer)
          settled()
        })
      }),
    )
  }

  plans(): readonly ChainPlan[] {
    const out: ChainPlan[] = []
    for (const { scope, plans } of this.#byKey.values()) {
      for (const [hook, plan] of plans) if (plan !== EMPTY_PLAN) out.push(toChainPlan(hook, scope, plan))
    }
    return out
  }
}

export function createKernel<H extends HookMapShape<H>>(options: KernelOptions<H>): Kernel<H> {
  return new Kernel(options)
}
