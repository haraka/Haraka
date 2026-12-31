import type { BaseCtx, ServerCtx, ServerInfo, Session, SessionCtx, Transaction, TransactionCtx } from './context.ts'
import type { Action, DecisionOf } from './decision.ts'
import type { LogRecord } from './log.ts'
import type { MessageBody } from './message.ts'
import type { MaybePromise } from './util.ts'

/**
 * How a hook's handlers run and what they return.
 * - decide: series, first decision wins.
 * - provide: series, first value (or decision) wins; `value` is what is provided.
 * - transform: series, each handler gets the previous `value` and may return a new one; `undefined` keeps it.
 * - check: not a hook-map kind. Checks attach to a decide hook's phase through `defineCheck` and return findings,
 *   which the policy turns into that phase's decision.
 * - lifecycle: every handler runs, in order, awaited, returning nothing, bounded by the phase deadline. `on_error`
 *   applies: a crash is a 4xx (421 at connect), and an `init_*` crash stops startup with the plugin named.
 * - observe: after the reply is written; errors are only logged. `observe` returns a promise that settles when every
 *   handler has, or at the deadline. SMTP awaits it for `queue_ok`, so the next command waits for the handlers; no
 *   other caller waits.
 */
export type HookKind = 'decide' | 'provide' | 'transform' | 'check' | 'lifecycle' | 'observe'

/** What a handler receives (its config left `unknown`) and the state the kernel builds that context from. */
export interface ContextKind<Ctx extends BaseCtx<unknown> = BaseCtx<unknown>, Target = unknown> {
  readonly ctx: Ctx
  readonly target: Target
}

/**
 * For hooks of the server process, not of a session: the v3 `init_*` and `log` hooks. Native plugins use `setup(env)`.
 */
export interface ServerContext extends ContextKind<ServerCtx<unknown>, ServerInfo> {}
/**
 * For hooks that run in a session, with or without a transaction: connect, HELO/EHLO, AUTH, commands and disconnect.
 */
export interface SessionContext extends ContextKind<SessionCtx<unknown>, Session> {}
/** For hooks that run while a transaction exists: from MAIL FROM to the queue. */
export interface TransactionContext<B extends MessageBody = MessageBody>
  extends ContextKind<TransactionCtx<unknown, B>, Transaction<B>> {}

/** The shape every hook-map entry has. `decisions` is `never` where a handler may not decide. */
export interface HookSpec {
  readonly kind: Exclude<HookKind, 'check'>
  readonly context: ContextKind
  readonly args: readonly unknown[]
  readonly decisions: Action
  readonly value: unknown
}

export interface DecideSpec<K extends ContextKind, Args extends readonly unknown[], D extends Action> {
  readonly kind: 'decide'
  readonly context: K
  readonly args: Args
  readonly decisions: D
  readonly value: never
}
export interface ProvideSpec<K extends ContextKind, Args extends readonly unknown[], V, D extends Action = never> {
  readonly kind: 'provide'
  readonly context: K
  readonly args: Args
  readonly decisions: D
  readonly value: V
}
export interface TransformSpec<
  K extends ContextKind,
  V,
  Args extends readonly unknown[] = [],
  D extends Action = never,
> {
  readonly kind: 'transform'
  readonly context: K
  readonly args: Args
  readonly decisions: D
  readonly value: V
}
export interface LifecycleSpec<K extends ContextKind, Args extends readonly unknown[] = []> {
  readonly kind: 'lifecycle'
  readonly context: K
  readonly args: Args
  readonly decisions: never
  readonly value: never
}
export interface ObserveSpec<K extends ContextKind, Args extends readonly unknown[] = []> {
  readonly kind: 'observe'
  readonly context: K
  readonly args: Args
  readonly decisions: never
  readonly value: never
}

export type Refuse = 'reject' | 'tempfail' | 'disconnect'
export type Verdict = 'accept' | Refuse

/**
 * A hook map: hook name → spec. Each protocol package exports one (`SmtpHooks`, `ImapHooks`, ...) and the `haraka`
 * package composes them with `interface HarakaHooks extends CoreHooks, SmtpHooks, ... {}`. Composition is explicit
 * (decisions-needed #2): two maps that define one name differently make that `extends` a compile error.
 */
export type HookMapShape<H> = { readonly [N in keyof H]: HookSpec }

/** The protocol-free hooks: process lifecycle and the v3 log hook. */
export interface CoreHooks {
  /** v3; legacy stage only. Runs once in each process that hosts plugins. Native plugins use `setup()`. */
  init_master: LifecycleSpec<ServerContext>
  init_child: LifecycleSpec<ServerContext>
  /** v3; legacy only. The server never runs it and sets no `server.http`: native plugins use the admin API extension point. */
  init_http: LifecycleSpec<ServerContext>
  init_wss: LifecycleSpec<ServerContext>
  /** v3; legacy stage only. Native logging uses LogSink, never a hook chain (00 §3.2.9). */
  log: ObserveSpec<ServerContext, [record: LogRecord]>
}

export type HookName<H> = keyof H & string

type KindOf<H, N extends PropertyKey> = H[N & keyof H] extends { readonly kind: infer K } ? K : never
type NamesOfKind<H, K extends HookKind> = { [N in HookName<H>]: KindOf<H, N> extends K ? N : never }[HookName<H>]

export type DecideHookName<H> = NamesOfKind<H, 'decide'>
export type ProvideHookName<H> = NamesOfKind<H, 'provide'>
export type TransformHookName<H> = NamesOfKind<H, 'transform'>
export type LifecycleHookName<H> = NamesOfKind<H, 'lifecycle'>
export type ObserveHookName<H> = NamesOfKind<H, 'observe'>

/** The context a handler of hook N gets, with the plugin's config type C. */
export type HookCtx<H, N extends PropertyKey, C> = H[N & keyof H] extends {
  readonly context: { readonly ctx: infer X }
}
  ? X & { readonly config: Readonly<C> }
  : never
/** The state the kernel takes for hook N. */
export type HookTarget<H, N extends PropertyKey> = H[N & keyof H] extends {
  readonly context: { readonly target: infer T }
}
  ? T
  : never
export type HookArgs<H, N extends PropertyKey> = H[N & keyof H] extends {
  readonly args: infer A extends readonly unknown[]
}
  ? A
  : never
export type HookDecision<H, N extends PropertyKey> = H[N & keyof H] extends {
  readonly decisions: infer D extends Action
}
  ? DecisionOf<D>
  : never
export type HookValue<H, N extends PropertyKey> = H[N & keyof H] extends { readonly value: infer V } ? V : never

/**
 * The handler type for hook N of map H with plugin config C. Returning `undefined` (or nothing) means continue. Sync
 * returns stay on the kernel's sync fast path; only a returned promise is awaited (00 §1.2).
 */
export type HookHandler<H, N extends PropertyKey, C = unknown> =
  KindOf<H, N> extends 'decide'
    ? (ctx: HookCtx<H, N, C>, ...args: HookArgs<H, N>) => MaybePromise<HookDecision<H, N> | undefined | void>
    : KindOf<H, N> extends 'provide'
      ? (
          ctx: HookCtx<H, N, C>,
          ...args: HookArgs<H, N>
        ) => MaybePromise<HookValue<H, N> | HookDecision<H, N> | undefined | void>
      : KindOf<H, N> extends 'transform'
        ? (
            ctx: HookCtx<H, N, C>,
            value: HookValue<H, N>,
            ...args: HookArgs<H, N>
          ) => MaybePromise<HookValue<H, N> | HookDecision<H, N> | undefined | void>
        : (ctx: HookCtx<H, N, C>, ...args: HookArgs<H, N>) => MaybePromise<void>

export type PluginHooks<H, C> = { readonly [N in HookName<H>]?: HookHandler<H, N, C> }
