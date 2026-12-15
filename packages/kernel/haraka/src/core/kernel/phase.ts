import diagnostics_channel from 'node:diagnostics_channel'
import { inspect } from 'node:util'

import {
  type Action,
  type DecidedBy,
  type DecidedReason,
  type Decision,
  type FindingRef,
  isDecision,
  type RecordedDecision,
  type Tempfail,
} from '../decision.ts'
import type { DiagnosticIds } from '../diagnostics.ts'
import { AbortError, PluginError, type PluginFailure } from '../errors.ts'
import type { HookKind } from '../hooks.ts'
import type { PluginName } from '../ids.ts'
import type { Logger } from '../log.ts'
import { logScope } from '../runtime/logger.ts'
import type { FindingValue, Findings, FindingsView } from '../plugin.ts'
import type { Services } from '../services.ts'
import { type ContextPhase, type ContextView, HookContext } from './context.ts'
import type { Entry, HookInfo, Plan } from './plan.ts'
import { matchRule } from './policy.ts'

/** What a phase needs from the kernel that runs it. */
export interface PhaseHost {
  readonly services: Services
  readonly log: Logger
  readonly deadlineMs: number
  crashReply(hook: string, closes: boolean): Tempfail
  findings(view: ContextView): FindingsStore
  /** Runs the deny chain for a refusal; undefined when there is none. */
  deny(view: ContextView, denied: RecordedDecision): DenyResult
  failed(entry: Entry, hook: string, failure: PluginFailure, error: unknown, view: ContextView): void
  // biome-ignore lint/suspicious/noExplicitAny: phases of every outcome type are tracked together
  track(phase: Phase<any>, on: boolean): void
}

export type DenyResult = undefined | boolean | { readonly promise: Promise<boolean>; readonly phase: DecidePhase }

/** One target's findings across phases, read by `when`, policies and `outcome.findings`. */
export interface FindingsStore {
  readonly map: Map<PluginName, Findings>
  readonly view: FindingsView
}

export const NEXT: unique symbol = Symbol('next')
export const ASYNC: unique symbol = Symbol('async')
type Step<O> = O | typeof NEXT | typeof ASYNC

const MAX_TIMER_MS = 2 ** 31 - 1

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function'

/** Fixed-arity calls for the common cases: a spread call is slower on the sync fast path. */
function call(fn: Entry['fn'], ctx: unknown, args: readonly unknown[]): unknown {
  switch (args.length) {
    case 0:
      return fn(ctx)
    case 1:
      return fn(ctx, args[0])
    case 2:
      return fn(ctx, args[0], args[1])
    default:
      return fn(ctx, ...args)
  }
}

const hookChannel = diagnostics_channel.channel('haraka:hook')
const decisionChannel = diagnostics_channel.channel('haraka:decision')
const checkChannel = diagnostics_channel.channel('haraka:check')

function allowed(decision: Decision, permitted: readonly Action[] | undefined): boolean {
  if (permitted !== undefined && !permitted.includes(decision.action)) return false
  if (decision.action === 'reject') return Math.floor(decision.code / 100) === 5
  if (decision.action === 'tempfail') return Math.floor(decision.code / 100) === 4
  return true
}

/**
 * One call of one hook: a cursor over the flattened chain that runs synchronously until a handler returns a
 * promise, then continues from the settled value (05 §8.1). One timer guards the phase, armed at the first async
 * handler and re-armed for a handler with its own `timeout_ms`.
 */
export abstract class Phase<O = unknown> implements ContextPhase {
  readonly host: PhaseHost
  readonly hook: string
  readonly info: HookInfo<unknown>
  readonly kind: HookKind
  readonly plan: Plan
  readonly view: ContextView
  readonly args: readonly unknown[]
  i = 0
  done = false
  /** Bumped on every wait, so a late settle of an abandoned promise is ignored. */
  token = 0
  pending: Entry | null = null
  deadline = 0
  timer: ReturnType<typeof setTimeout> | undefined
  timerAt = 0
  contexts: HookContext[] | null = null
  resolve: ((outcome: O) => void) | undefined
  /** Read once per phase: someone subscribed to `haraka:hook` timings. */
  readonly timed = hookChannel.hasSubscribers

  constructor(
    host: PhaseHost,
    hook: string,
    info: HookInfo<unknown>,
    plan: Plan,
    view: ContextView,
    args: readonly unknown[],
  ) {
    this.host = host
    this.hook = hook
    this.info = info
    this.kind = info.kind
    this.plan = plan
    this.view = view
    this.args = args
  }

  get services(): Services {
    return this.host.services
  }

  get log(): Logger {
    return this.host.log
  }

  abstract run(): Step<O>
  /** The outcome when the deadline passes or the session goes away. */
  abstract timedOut(entry: Entry | null): O
  abstract aborted(): O

  start(): O | Promise<O> {
    const r = this.plan.needsScope ? logScope.run(this.view.logContext, () => this.run()) : this.run()
    if (r === ASYNC) return new Promise<O>((resolve) => (this.resolve = resolve))
    this.close()
    return r as O
  }

  ctx(entry: Entry): HookContext {
    return new HookContext(this, entry)
  }

  signalFor(ctx: HookContext): AbortSignal {
    if (ctx.controller === undefined) {
      ctx.controller = new AbortController()
      if (this.done) ctx.controller.abort(new AbortError('ABORT_CANCEL', `${this.hook} phase is over`))
      else {
        this.contexts ??= []
        this.contexts.push(ctx)
      }
    }
    return ctx.controller.signal
  }

  /**
   * Calls a handler; a sync throw is a crash, a thenable is awaited through `then`. `then` is a closure only on the
   * async path: the sync path hands the value straight to `step`, with no allocation beyond the context.
   */
  invoke(
    entry: Entry,
    ctx: HookContext,
    args: readonly unknown[],
    step: (entry: Entry, v: unknown) => Step<O>,
  ): Step<O> {
    let r: unknown
    const timed = this.timed
    const t0 = timed ? performance.now() : 0
    try {
      r = call(entry.fn, ctx, args)
    } catch (err) {
      return this.crash(entry, 'throw', err)
    }
    if (isThenable(r)) {
      // the promise's own time: a hook that times out or outlives the phase publishes nothing
      const settled = timed ? () => this.hookTimed(entry, performance.now() - t0, true) : undefined
      return this.wait(r, entry, (v) => step(entry, v), settled)
    }
    if (timed) this.hookTimed(entry, performance.now() - t0, false)
    return step(entry, r)
  }

  hookTimed(entry: Entry, durationMs: number, async: boolean): void {
    hookChannel.publish({ hook: this.hook, plugin: entry.name, durationMs, async, ...this.ids() })
  }

  /** The session and transaction a message names; null outside a session (connect_init, init_master). */
  protected ids(): DiagnosticIds {
    return { session: this.view.session?.id ?? null, txn: this.view.txn?.id ?? null }
  }

  wait(
    p: PromiseLike<unknown>,
    entry: Entry | null,
    then: (v: unknown) => Step<O>,
    settled?: () => void,
  ): typeof ASYNC {
    const token = ++this.token
    this.pending = entry
    if (this.deadline === 0) this.host.track(this, true)
    this.arm(entry)
    p.then(
      (v) => {
        if (token !== this.token || this.done) return
        settled?.()
        this.proceed(then(v))
      },
      (err: unknown) => {
        if (token !== this.token || this.done) return
        settled?.()
        // A null entry is a deny chain, which never rejects.
        this.proceed(this.crash(entry as Entry, 'reject', err))
      },
    )
    return ASYNC
  }

  proceed(step: Step<O>): void {
    this.pending = null
    const r = step === NEXT ? this.run() : step
    if (r !== ASYNC) this.finish(r as O)
  }

  /**
   * A handler with its own `timeout_ms` gets that long, also past the phase deadline, which moves out to its end: v3
   * gave each plugin its own timeout (`<name>.timeout`) and had no phase deadline.
   */
  arm(entry: Entry | null): void {
    const now = performance.now()
    if (this.deadline === 0) this.deadline = now + (this.info.deadlineMs ?? this.host.deadlineMs)
    const at = entry !== null && entry.timeoutMs > 0 ? now + entry.timeoutMs : this.deadline
    if (at > this.deadline) this.deadline = at
    if (this.timer !== undefined && this.timerAt === at) return
    clearTimeout(this.timer)
    this.timerAt = at
    // Node fires a longer delay after 1 ms
    this.timer = setTimeout(() => this.fire(), Math.min(at - now, MAX_TIMER_MS))
  }

  fire(): void {
    this.timer = undefined
    const entry = this.pending
    const phaseOver = entry === null || entry.timeoutMs === 0
    this.token++
    this.pending = null
    if (entry !== null)
      this.abortEntry(entry, new AbortError('ABORT_TIMEOUT', `${entry.name} timed out in ${this.hook}`))
    if (entry !== null && !phaseOver) {
      this.proceed(this.crash(entry, 'timeout', undefined))
      return
    }
    if (entry !== null) this.host.failed(entry, this.hook, 'timeout', undefined, this.view)
    this.finish(this.timedOut(entry))
  }

  abortEntry(entry: Entry, reason: AbortError): void {
    for (const ctx of this.contexts ?? []) {
      if ((ctx.plugin as Entry['info']) === entry.info) ctx.controller?.abort(reason)
    }
  }

  /** The session went away (disconnect) or the process is draining. */
  abort(reason: AbortError, end: boolean): void {
    for (const ctx of this.contexts ?? []) ctx.controller?.abort(reason)
    if (!end) return
    this.token++
    this.finish(this.aborted())
  }

  finish(outcome: O): void {
    this.close()
    this.host.track(this, false)
    ;(this.resolve as (o: O) => void)(outcome)
  }

  close(): void {
    this.done = true
    clearTimeout(this.timer)
    if (this.contexts === null) return
    const reason = new AbortError('ABORT_CANCEL', `${this.hook} phase is over`)
    for (const ctx of this.contexts) ctx.controller?.abort(reason)
  }

  decidedBy(entry: Entry | null, reason: DecidedReason, extra?: { rule?: string; findings?: FindingRef[] }): DecidedBy {
    const by: DecidedBy = {
      plugin: entry === null ? 'core' : entry.name,
      hook: this.hook,
      kind: entry?.kind === 'check' ? 'check' : this.kind,
      scope: entry === null ? (this.view.scope.chain[0] as DecidedBy['scope']) : entry.plugin.binding.scope,
      reason,
      ...extra,
      at: Date.now(),
    }
    if (decisionChannel.hasSubscribers)
      decisionChannel.publish({
        decidedBy: by,
        session: this.view.session?.id ?? null,
        txn: this.view.txn?.id ?? null,
      })
    return by
  }

  /** on_error (00 §9.1): `continue` logs and moves on; `tempfail` ends the phase with the crash reply. */
  crash(entry: Entry, failure: PluginFailure, error: unknown): Step<O> {
    // a wrapped v3 plugin throws a PluginError naming how its own runner saw it fail (a timeout, say)
    const kind = error instanceof PluginError ? error.failure : failure
    this.host.failed(entry, this.hook, kind, error, this.view)
    if (entry.onError === 'continue') return NEXT
    return this.failedOutcome(entry, kind, error)
  }

  abstract failedOutcome(entry: Entry, failure: PluginFailure, error: unknown): O

  crashDecision(): Tempfail {
    return this.host.crashReply(this.hook, this.info.crashCloses === true)
  }

  /** A returned value that is neither nothing, `continue` nor an allowed decision. */
  invalid(entry: Entry, value: unknown): Step<O> {
    // inspect, as JSON.stringify throws on a cycle or a BigInt and would escape the phase
    const shown = inspect(value, { depth: 2, maxArrayLength: 10, maxStringLength: 200, breakLength: Infinity })
    return this.crash(entry, 'invalid-return', new TypeError(`returned ${shown}`))
  }

  accepts(decision: Decision): boolean {
    return allowed(decision, this.info.decisions)
  }
}

export interface DecidedOutcome {
  readonly decision: Decision | undefined
  readonly decidedBy: DecidedBy | null
}

const isRefusal = (d: Decision): boolean => d.action === 'reject' || d.action === 'tempfail'

type CheckState =
  | { readonly state: 'done'; readonly findings: unknown }
  | { readonly state: 'pending'; readonly promise: PromiseLike<unknown> }
  | { readonly state: 'skip' }
  /** Its `when` reads a finding of a check in this phase, so it starts once that check is consumed. */
  | { readonly state: 'deferred' }
  | { readonly state: 'crash'; readonly failure: 'throw'; readonly error: unknown }

/** decide: series, first decision wins; checks run in parallel and their findings go through the policy. */
export class DecidePhase extends Phase<DecidedOutcome & { readonly findings: FindingsView }> {
  decision: Decision | undefined
  by: DecidedBy | null = null
  /** The decision came from the walk (not a phase policy), so a deny override resumes the walk. */
  fromWalk = false
  policyIndex = 0
  denied = false
  checks: Map<Entry, CheckState> | null = null
  store: FindingsStore | null = null
  denyPhase: DecidePhase | null = null

  override close(): void {
    super.close()
    this.denyPhase?.abort(new AbortError('ABORT_CANCEL', `${this.hook} phase is over`), true)
    this.denyPhase = null
  }

  outcome() {
    return { decision: this.decision, decidedBy: this.by, findings: this.findings().view }
  }

  findings(): FindingsStore {
    this.store ??= this.host.findings(this.view)
    return this.store
  }

  timedOut(entry: Entry | null) {
    if (entry?.onError === 'continue') return this.outcome()
    this.decision = this.crashDecision()
    this.by = this.decidedBy(entry, 'timeout')
    return this.outcome()
  }

  aborted() {
    return this.outcome()
  }

  failedOutcome(entry: Entry, failure: PluginFailure) {
    this.decision = this.crashDecision()
    this.by = this.decidedBy(entry, failure === 'timeout' ? 'timeout' : 'error')
    return this.outcome()
  }

  run(): Step<ReturnType<DecidePhase['outcome']>> {
    const entries = this.plan.entries
    for (;;) {
      while (this.decision === undefined && this.i < entries.length) {
        const entry = entries[this.i++] as Entry
        const step = entry.kind === 'hook' ? this.runHook(entry) : this.runCheck(entry)
        if (step !== NEXT) return step
      }
      // A hook's own decision is final; phase policies refine what the checks proposed.
      const hookDecided = this.decision !== undefined && this.by?.kind !== 'check'
      while (!hookDecided && this.policyIndex < this.plan.policies.length) {
        const entry = this.plan.policies[this.policyIndex++] as Entry
        const ctx = this.ctx(entry)
        const step = this.invoke(entry, ctx, [this.findings().view, this.decision], this.onPolicy)
        if (step !== NEXT) return step
      }
      const step = this.settle()
      if (step !== NEXT) return step
    }
  }

  runHook(entry: Entry): Step<ReturnType<DecidePhase['outcome']>> {
    return this.invoke(entry, this.ctx(entry), this.args, this.onReturned)
  }

  readonly onReturned = (entry: Entry, v: unknown) => this.onDecision(entry, v, 'returned')

  onDecision(entry: Entry, v: unknown, reason: DecidedReason, extra?: { rule?: string; findings?: FindingRef[] }) {
    if (v === undefined || (isDecision(v) && v.action === 'continue')) return NEXT
    if (!isDecision(v) || !this.accepts(v)) return this.invalid(entry, v)
    this.decision = v
    this.by = this.decidedBy(entry, reason, extra)
    this.fromWalk = true
    return NEXT
  }

  readonly onPolicy = (entry: Entry, v: unknown) => {
    if (v === undefined) return NEXT
    if (!isDecision(v) || !this.accepts(v)) return this.invalid(entry, v)
    if (v.action === 'continue') return NEXT
    this.decision = v
    this.by = this.decidedBy(entry, 'policy', { findings: this.refs() })
    this.fromWalk = false
    return NEXT
  }

  refs(): FindingRef[] {
    return [...this.findings().view.refs()]
  }

  /** After the walk and the phase policies: a refusal goes through the deny chain once. */
  settle(): Step<ReturnType<DecidePhase['outcome']>> {
    const d = this.decision
    if (d === undefined || this.denied || !isRefusal(d)) return this.outcome()
    this.denied = true
    const r = this.host.deny(this.view, { decision: d, decidedBy: this.by as DecidedBy })
    if (r === undefined || r === false) return this.outcome()
    if (r === true) return this.overridden()
    this.denyPhase = r.phase
    return this.wait(r.promise, null, (accepted) => {
      this.denyPhase = null
      return accepted ? this.overridden() : this.outcome()
    })
  }

  /** v3 OK from a deny hook: drop the refusal and resume the original chain after the plugin that refused. */
  overridden(): Step<ReturnType<DecidePhase['outcome']>> {
    const resume = this.fromWalk
    this.decision = undefined
    this.by = null
    this.denied = false
    if (!resume) return this.outcome()
    this.policyIndex = 0
    return NEXT
  }

  /** Starts every check of the phase at once, so they overlap; the walk consumes them in config order. */
  startChecks(): Map<Entry, CheckState> {
    const checks = new Map<Entry, CheckState>()
    const later = this.plan.entries.slice(this.i - 1).filter((e) => e.kind === 'check')
    const names = new Set<string>(later.map((e) => e.name))
    for (const entry of later) {
      const reads = typeof entry.when === 'object' ? Object.keys(entry.when.findings ?? {}) : []
      const waits = reads.some((path) => names.has(path.slice(0, path.indexOf('.'))))
      checks.set(entry, waits ? { state: 'deferred' } : this.startCheck(entry))
    }
    return checks
  }

  startCheck(entry: Entry): CheckState {
    const ctx = this.ctx(entry)
    const skip = this.skipReason(entry, ctx)
    if (skip !== null) return this.checkSkipped(entry, skip)
    const input: Record<string, unknown> = {}
    for (const [key, name, resolve] of entry.needs) {
      const value = resolve(this.view)
      if (value === undefined) return this.checkSkipped(entry, `needs ${key}`)
      input[name] = value
    }
    const timed = this.timed
    const t0 = timed ? performance.now() : 0
    try {
      const r = (entry.fn as (c: unknown, i: unknown) => unknown)(ctx, input)
      if (!isThenable(r)) {
        this.checkDone(entry, r, t0, false)
        return { state: 'done', findings: r }
      }
      // The walk may end before it reaches this check; its findings are published all the same, its rejection dropped.
      const settled = timed ? () => this.hookTimed(entry, performance.now() - t0, true) : undefined
      r.then((v) => this.checkDone(entry, v, t0, true), settled ?? (() => undefined))
      return { state: 'pending', promise: r }
    } catch (error) {
      if (timed) this.hookTimed(entry, performance.now() - t0, false)
      return { state: 'crash', failure: 'throw', error }
    }
  }

  /** A finished check: its time on `haraka:hook`, its findings on `haraka:check` (a crash is `haraka:plugin:error`). */
  checkDone(entry: Entry, v: unknown, t0: number, async: boolean): void {
    if (this.timed) this.hookTimed(entry, performance.now() - t0, async)
    if (!checkChannel.hasSubscribers || typeof v !== 'object' || v === null || Array.isArray(v)) return
    checkChannel.publish({
      plugin: entry.name,
      hook: this.hook,
      findings: v as Readonly<Record<string, unknown>>,
      ...this.ids(),
    })
  }

  checkSkipped(entry: Entry, skip: string): CheckState {
    this.view.results?.add(entry.name, { skip })
    if (checkChannel.hasSubscribers) checkChannel.publish({ plugin: entry.name, hook: this.hook, skip, ...this.ids() })
    return { state: 'skip' }
  }

  skipReason(entry: Entry, ctx: HookContext): string | null {
    const when = entry.when
    if (when === undefined) return null
    if (typeof when === 'function') return when(ctx) ? null : 'when'
    const session = this.view.session
    if (when.relaying !== undefined && when.relaying !== this.view.relaying) return 'when relaying'
    if (when.tls !== undefined && when.tls !== (session?.tls != null)) return 'when tls'
    if (when.authenticated !== undefined && when.authenticated !== (session?.auth != null)) {
      return 'when authenticated'
    }
    for (const [path, expected] of Object.entries(when.findings ?? {})) {
      const dot = path.indexOf('.')
      const actual = this.findings().map.get(path.slice(0, dot) as PluginName)?.[path.slice(dot + 1)]
      const options: readonly FindingValue[] = Array.isArray(expected) ? expected : [expected]
      if (actual === undefined || !options.includes(actual)) return `when ${path}`
    }
    return null
  }

  runCheck(entry: Entry): Step<ReturnType<DecidePhase['outcome']>> {
    this.checks ??= this.startChecks()
    let state = this.checks.get(entry) as CheckState
    if (state.state === 'deferred') state = this.startCheck(entry)
    if (state.state === 'skip') return NEXT
    if (state.state === 'crash') return this.crash(entry, state.failure, state.error)
    if (state.state === 'done') return this.onFindings(entry, state.findings)
    return this.wait((state as { promise: PromiseLike<unknown> }).promise, entry, (v) => this.onFindings(entry, v))
  }

  onFindings(entry: Entry, v: unknown): Step<ReturnType<DecidePhase['outcome']>> {
    // a check returns findings, never a decision, whatever its keys are called
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return this.invalid(entry, v)
    const findings = v as Findings
    this.view.results?.add(entry.name, findings)
    this.findings().map.set(entry.name, findings)
    const refs = Object.entries(findings).map(([key, value]) => ({ check: entry.name, key, value }))
    const matched = matchRule(entry.rules, findings)
    if (matched !== undefined) {
      if (matched.rule === null) return NEXT
      return this.onDecision(entry, matched.rule, 'policy', { rule: matched.key, findings: refs })
    }
    if (entry.policy === undefined) return NEXT
    const policy = entry.policy
    const ctx = this.ctx(entry)
    const view = this.findings().view
    let r: unknown
    try {
      r = policy(ctx, findings, view)
    } catch (err) {
      return this.crash(entry, 'throw', err)
    }
    const then = (d: unknown) => this.onDecision(entry, d, 'policy', { findings: refs })
    return isThenable(r) ? this.wait(r, entry, then) : then(r)
  }
}

export interface ValueOutcome extends DecidedOutcome {
  readonly value: unknown
}

/** provide: series; the first value or refusal wins. transform: each handler gets the previous value. */
export class ValuePhase extends Phase<ValueOutcome> {
  value: unknown
  decision: Decision | undefined
  by: DecidedBy | null = null
  readonly transform: boolean

  constructor(
    host: PhaseHost,
    hook: string,
    info: HookInfo<unknown>,
    plan: Plan,
    view: ContextView,
    args: readonly unknown[],
    initial: unknown,
  ) {
    super(host, hook, info, plan, view, args)
    this.transform = info.kind === 'transform'
    this.value = initial
  }

  outcome(): ValueOutcome {
    return { value: this.value, decision: this.decision, decidedBy: this.by }
  }

  timedOut(entry: Entry | null) {
    if (entry?.onError === 'continue') return this.outcome()
    this.decision = this.crashDecision()
    this.by = this.decidedBy(entry, 'timeout')
    return this.outcome()
  }

  aborted() {
    return this.outcome()
  }

  failedOutcome(entry: Entry, failure: PluginFailure) {
    this.decision = this.crashDecision()
    this.by = this.decidedBy(entry, failure === 'timeout' ? 'timeout' : 'error')
    return this.outcome()
  }

  run(): Step<ValueOutcome> {
    const entries = this.plan.entries
    while (this.i < entries.length) {
      const entry = entries[this.i++] as Entry
      const args = this.transform ? [this.value, ...this.args] : this.args
      const step = this.invoke(entry, this.ctx(entry), args, this.onValue)
      if (step !== NEXT) return step
    }
    return this.outcome()
  }

  readonly onValue = (entry: Entry, v: unknown): Step<ValueOutcome> => {
    if (v === undefined) return NEXT
    if (isDecision(v)) {
      if (v.action === 'continue') return NEXT
      if (!this.accepts(v)) return this.invalid(entry, v)
      this.decision = v
      this.by = this.decidedBy(entry, 'returned')
      return this.outcome()
    }
    this.value = v
    if (this.transform) return NEXT
    this.by = this.decidedBy(entry, 'returned')
    return this.outcome()
  }
}

export interface LifecycleResult extends DecidedOutcome {
  readonly failure: PluginError | null
  readonly decision: Tempfail | undefined
}

/** lifecycle: every handler, in order, awaited; the first failure under on_error=tempfail ends the chain. */
export class LifecyclePhase extends Phase<LifecycleResult> {
  /** A lifecycle phase waits only on handlers, so `entry` is never null here. */
  timedOut(entry: Entry | null): LifecycleResult {
    if ((entry as Entry).onError === 'continue') return { failure: null, decision: undefined, decidedBy: null }
    return this.fail(entry as Entry, 'timeout', undefined)
  }

  aborted(): LifecycleResult {
    return { failure: null, decision: undefined, decidedBy: null }
  }

  failedOutcome(entry: Entry, failure: PluginFailure, error: unknown): LifecycleResult {
    return this.fail(entry, failure, error)
  }

  fail(entry: Entry, failure: PluginFailure, error: unknown): LifecycleResult {
    return {
      failure: new PluginError(entry.name, this.hook, failure, error),
      decision: this.crashDecision(),
      decidedBy: this.decidedBy(entry, failure === 'timeout' ? 'timeout' : 'error'),
    }
  }

  readonly onDone = (entry: Entry, v: unknown): Step<LifecycleResult> =>
    v === undefined ? NEXT : this.invalid(entry, v)

  run(): Step<LifecycleResult> {
    const entries = this.plan.entries
    while (this.i < entries.length) {
      const entry = entries[this.i++] as Entry
      const step = this.invoke(entry, this.ctx(entry), this.args, this.onDone)
      if (step !== NEXT) return step
    }
    return { failure: null, decision: undefined, decidedBy: null }
  }
}
