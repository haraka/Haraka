import type { Decision, DecisionOf, EnhancedStatus, FindingRef } from './decision.ts'
import type { OnError } from './error-policy.ts'
import type { DecideHookName, HookCtx, HookMapShape, PluginHooks } from './hooks.ts'
import type { PluginName } from './ids.ts'
import type { Logger } from './log.ts'
import type { ExtensionPoint, ExtensionPointBinding, ServiceRef, Services } from './services.ts'
import type { StandardSchemaV1 } from './standard-schema.ts'
import type { MaybePromise } from './util.ts'

/** How a plugin's extra config file is read; the three flat formats are v3's `list`, `value` and `data`. */
export type ConfigFileFormat = 'list' | 'value' | 'data' | 'json' | 'yaml' | 'hjson' | 'ini'

/** An extra file of a plugin. A missing one is the format's empty value unless `required`. */
export interface PluginFileSpec {
  readonly file: string
  readonly format: ConfigFileFormat
  readonly required?: boolean
  /** Validates an ini, json, yaml or hjson file. */
  readonly schema?: StandardSchemaV1<unknown, unknown>
}

/**
 * A plugin's config file and its schema. The daemon reads `file` (ini/json/yaml) from the config dir; library mode
 * passes the same shape as a plain object (00 §9.5). Precedence: env > file > schema defaults.
 *
 * `files` are the plugin's other files, under `config.files.<name>` beside the main file's snapshot; `defaults` is
 * the plugin's own config dir, merged key by key under the operator's files. `C` includes `files` when it is set, so
 * `schema` validates the main file only.
 */
export interface PluginConfigSpec<C> {
  readonly file: string
  readonly schema: StandardSchemaV1<unknown, MainConfig<C>>
  readonly files?: Readonly<Record<string, PluginFileSpec>>
  readonly defaults?: string | URL
}

/** What the main file's schema returns: `C` without the `files` the plugin's other files add. */
export type MainConfig<C> = C extends { readonly files: unknown } ? unknown : C

/**
 * What `setup(env)` receives, once in each process that hosts the plugin.
 * @v3 exports.register
 */
export interface SetupEnv<C> {
  /**
   * The logger of the plugin, with scope `boot`.
   * @v3 this.loginfo
   */
  readonly log: Logger
  /**
   * The config snapshot at startup.
   * @v3 this.cfg
   */
  readonly config: Readonly<C>
  /** The services the server provides, by reference. */
  readonly services: Services
  /** Aborts on shutdown. */
  readonly signal: AbortSignal
  /** Publishes a service for other plugins to look up with `ctx.services`. */
  provideService<T>(ref: ServiceRef<T>, impl: T): void
  /** The API another plugin published; only for plugins listed in `extends`. */
  extensionPoint<T>(point: ExtensionPoint<T>): T
  /**
   * Runs on shutdown after drain, in reverse setup order.
   * @v3 exports.shutdown
   */
  onShutdown(step: () => MaybePromise<void>): void
  /**
   * Runs after each successful config reload with the new snapshot.
   * @v3 this.config.get
   */
  onReload(step: (config: Readonly<C>) => MaybePromise<void>): void
}

interface PluginCommon<C> {
  readonly name: string
  readonly version?: string
  readonly config?: PluginConfigSpec<C>
  /**
   * Plugins whose extension points this one adds to. Core runs their `provides` first, then this plugin's setup, then
   * theirs (Backstage: modules initialise before the plugin they extend).
   */
  readonly extends?: readonly string[]
  /** Extension points this plugin publishes. */
  readonly provides?: readonly ExtensionPointBinding[]
  setup?(env: SetupEnv<C>): MaybePromise<void>
  /** Overridable per binding in config/plugins (`on_error=continue`). */
  readonly on_error?: OnError
  /** Per-hook budget inside the phase deadline; defaults to the phase's. */
  readonly timeout_ms?: number
}

/** A plugin for hook map H (the `haraka` package binds H to `HarakaHooks`). */
export interface PluginDefinition<H, C = unknown> extends PluginCommon<C> {
  readonly kind: 'plugin'
  readonly hooks?: PluginHooks<H, C>
  /**
   * Handlers at a v3 `register_hook` priority, by hook. A chain runs by priority (-100 first; `hooks` handlers and
   * checks are 0), then config/plugins position, then the order listed here. Read again after `Kernel.replan()`.
   */
  readonly prioritized?: Readonly<Record<string, readonly PrioritizedHandler[]>>
}

export interface PrioritizedHandler {
  readonly priority: number
  readonly run: (...args: never[]) => unknown
}

/**
 * Binds `definePlugin` to a hook map. Plugin authors import the bound one from `haraka`; a third-party protocol
 * package composes its own: `definePluginFor<HarakaHooks & MyHooks>()`.
 */
export const definePluginFor =
  <H extends HookMapShape<H>>() =>
  <C = Record<string, never>>(def: Omit<PluginDefinition<H, C>, 'kind'>): PluginDefinition<H, C> => ({
    ...def,
    kind: 'plugin',
  })

/** A map finding (Rspamd's `symbols`): rules and policies see its keys, not its values. */
export interface FindingMap {
  readonly [key: string]: unknown
}
export type FindingValue = string | number | boolean | null | readonly string[] | FindingMap
export type Findings = Readonly<Record<string, FindingValue>>

/**
 * What a check can declare it needs, as a map from need key to the value `run` receives. Each protocol package
 * exports its own (`SmtpNeeds`, `MimeNeeds`) and `haraka` composes them, as with hook maps.
 */
export type NeedKey<Nd> = keyof Nd & string
type InputName<K extends string> = K extends `${string}.${infer Last}` ? Last : K

/** `needs: ['remote.ip', 'envelope.mailFrom']` gives `run(ctx, { ip, mailFrom })`. */
export type NeedsInput<Nd, K extends NeedKey<Nd>> = { readonly [P in K as InputName<P>]: Nd[P] }

export type PolicyVerb = 'accept' | 'reject' | 'tempfail' | 'disconnect' | 'discard' | 'quarantine' | 'ignore'

/** The ini form: `reject`, `reject 550 5.7.23`, `reject 550 5.7.23 SPF failed`, `tempfail 451 4.7.24`. */
export type PolicyActionString = PolicyVerb | `${PolicyVerb} ${string}`

export interface PolicyAction {
  readonly verb: PolicyVerb
  readonly code?: number
  readonly enhanced?: EnhancedStatus
  readonly text?: string
}

type FindingRuleKey<F extends Findings> = {
  [K in keyof F & string]: F[K] extends string | number | boolean ? `${K}=${F[K]}` : `${K}=${string}`
}[keyof F & string]

/**
 * Shipped default verdicts, keyed `finding=value` (00 §9.2). The operator overrides any of them in the plugin's ini
 * `[policy]` section with the same keys. No rule language beyond equality.
 */
export type PolicyDefaults<F extends Findings> = { readonly [K in FindingRuleKey<F>]?: PolicyActionString }

export interface FindingsView {
  /** One check's findings for the current transaction (or session), across phases so far. */
  of<F extends Findings>(
    check: { readonly kind: 'check'; run(...args: never[]): MaybePromise<F> } | PluginName | string,
  ): Partial<F> | undefined
  all(): ReadonlyMap<PluginName, Findings>
  refs(): readonly FindingRef[]
}

/** A declarative skip condition: core evaluates it without calling the check, and external checks can declare it. */
export interface CheckWhen {
  readonly relaying?: boolean
  readonly tls?: boolean
  readonly authenticated?: boolean
  /** `{ 'spf.mfrom': 'none' }`: the other check's finding must equal one of the values. */
  readonly findings?: Readonly<Record<`${string}.${string}`, FindingValue | readonly FindingValue[]>>
}

/**
 * Method syntax keeps the parameter bivariant, so a check with a typed predicate still fits `AnyPluginDefinition`
 * (a function-typed property is checked contravariantly).
 */
type WhenPredicate<Ctx> = { check(ctx: Ctx): boolean }['check']

/**
 * The phases a check can attach to: the decide hooks of H. Its findings feed that phase's policy. Checks of one phase
 * run in parallel under the phase deadline (00 §4.1).
 */
export type CheckPhase<H> = DecideHookName<H>

export interface CheckDefinition<
  H,
  Nd,
  F extends Findings,
  Need extends NeedKey<Nd> = never,
  C = unknown,
  P extends string = CheckPhase<H>,
> extends PluginCommon<C> {
  readonly kind: 'check'
  readonly phase: P
  readonly needs: readonly Need[]
  readonly when?: CheckWhen | WhenPredicate<HookCtx<H, P, C>>
  /** Optional schema of F: used for docs, JSON Schema export and validating out-of-process findings. */
  readonly findings?: StandardSchemaV1<unknown, F>
  readonly defaults?: PolicyDefaults<F>
  /** Returns findings only, never a verdict. They land in `results` under the check's name. */
  run(ctx: HookCtx<H, P, C>, input: NeedsInput<Nd, Need>): MaybePromise<F>
  /** The optional code policy hook (00 §9.2): sees this check's findings and all others; runs after the ini rules matched nothing. */
  policy?(
    ctx: HookCtx<H, P, C>,
    findings: F,
    all: FindingsView,
  ): MaybePromise<
    DecisionOf<'accept' | 'reject' | 'tempfail' | 'disconnect' | 'discard' | 'quarantine'> | undefined | void
  >
}

/** Binds `defineCheck` to a hook map H and a needs map Nd. */
export const defineCheckFor =
  <H extends HookMapShape<H>, Nd = Record<never, never>>() =>
  <
    F extends Findings,
    Need extends NeedKey<Nd> = never,
    C = Record<string, never>,
    P extends CheckPhase<H> = CheckPhase<H>,
  >(
    def: Omit<CheckDefinition<H, Nd, F, Need, C, P>, 'kind'>,
  ): CheckDefinition<H, Nd, F, Need, C, P> => ({ ...def, kind: 'check' })

/** A phase-wide code policy that sees every check's findings (karma-style scoring). Runs after per-check rules. */
export interface PolicyDefinition<H, C = unknown, P extends string = CheckPhase<H>> extends PluginCommon<C> {
  readonly kind: 'policy'
  readonly phases: readonly P[]
  decide(
    ctx: HookCtx<H, P, C>,
    findings: FindingsView,
    proposed: Decision | undefined,
  ): MaybePromise<Decision | undefined | void>
}

export const definePolicyFor =
  <H extends HookMapShape<H>>() =>
  <C = Record<string, never>, P extends CheckPhase<H> = CheckPhase<H>>(
    def: Omit<PolicyDefinition<H, C, P>, 'kind'>,
  ): PolicyDefinition<H, C, P> => ({ ...def, kind: 'policy' })

// biome-ignore-start lint/suspicious/noExplicitAny: the loader holds definitions with unrelated config and finding
// types; handler parameters are contravariant, so `unknown` would reject every concrete definition.
export type AnyPluginDefinition =
  | PluginDefinition<any, any>
  | CheckDefinition<any, any, any, any, any, any>
  | PolicyDefinition<any, any, any>
// biome-ignore-end lint/suspicious/noExplicitAny: see above
