import type { DecidedBy, Tempfail } from './decision.ts'
import type { PluginError } from './errors.ts'
import type {
  DecideHookName,
  HookArgs,
  HookDecision,
  HookMapShape,
  HookTarget,
  HookValue,
  LifecycleHookName,
  ObserveHookName,
  ProvideHookName,
  TransformHookName,
} from './hooks.ts'
import type { FindingsView } from './plugin.ts'
import type { ChainPlan } from './scope.ts'
import type { MaybePromise } from './util.ts'

export interface DecideOutcome<H, N extends DecideHookName<H>> {
  /** Undefined: nobody decided; the protocol applies the phase default. */
  readonly decision: HookDecision<H, N> | undefined
  readonly decidedBy: DecidedBy | null
  readonly findings: FindingsView
}

export interface ProvideOutcome<H, N extends ProvideHookName<H>> {
  readonly value: HookValue<H, N> | undefined
  readonly decision: HookDecision<H, N> | undefined
  readonly decidedBy: DecidedBy | null
}

export interface TransformOutcome<H, N extends TransformHookName<H>> {
  readonly value: HookValue<H, N>
  readonly decision: HookDecision<H, N> | undefined
  readonly decidedBy: DecidedBy | null
}

/**
 * A lifecycle chain's result. `failure` is set when a handler crashed or passed the deadline under
 * `on_error=tempfail`; the protocol then sends `decision` (451 4.3.0; 421 4.3.0 + close at connect), and boot stops
 * on an `init_*` failure.
 */
export interface LifecycleOutcome {
  readonly failure: PluginError | null
  readonly decision: Tempfail | undefined
  readonly decidedBy: DecidedBy | null
}

/**
 * What a protocol session calls, generic over the composed hook map H. Chains are flattened per listener and scope
 * group at boot. A call returns synchronously when every handler did (the sync fast path) and a promise otherwise.
 * decide/provide/transform/lifecycle calls run under the phase deadline; `deny` and the policy run inside `decide`.
 */
export interface HookKernel<H extends HookMapShape<H>> {
  decide<N extends DecideHookName<H>>(
    hook: N,
    target: HookTarget<H, N>,
    ...args: HookArgs<H, N>
  ): MaybePromise<DecideOutcome<H, N>>
  provide<N extends ProvideHookName<H>>(
    hook: N,
    target: HookTarget<H, N>,
    ...args: HookArgs<H, N>
  ): MaybePromise<ProvideOutcome<H, N>>
  transform<N extends TransformHookName<H>>(
    hook: N,
    target: HookTarget<H, N>,
    value: HookValue<H, N>,
    ...args: HookArgs<H, N>
  ): MaybePromise<TransformOutcome<H, N>>
  lifecycle<N extends LifecycleHookName<H>>(
    hook: N,
    target: HookTarget<H, N>,
    ...args: HookArgs<H, N>
  ): MaybePromise<LifecycleOutcome>
  /**
   * Handlers run after the reply is written. The result settles when they all have, or at the hook's deadline, and
   * never rejects: await it to keep the next protocol step behind the observers. Nothing to await when none applies.
   */
  observe<N extends ObserveHookName<H>>(hook: N, target: HookTarget<H, N>, ...args: HookArgs<H, N>): MaybePromise<void>
  plans(): readonly ChainPlan[]
}
