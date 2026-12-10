import { schema, type Infer, type Shape } from '@haraka/config/schema'
import {
  type CheckDefinition,
  type CheckPhase,
  defineCheckFor,
  definePluginFor,
  definePolicyFor,
  type Findings,
  type NeedKey,
  type PluginConfigSpec,
  type PluginDefinition,
  type PolicyDefinition,
  type StandardSchemaV1,
} from '@haraka/core'
import type { HarakaHooks, HarakaNeeds } from './hooks.ts'

/** A plugin's config schema: a bare config DSL shape, or any Standard Schema (zod, valibot, arktype). */
export type ConfigInput = Shape | StandardSchemaV1

export type ConfigOf<S> = S extends StandardSchemaV1<unknown, infer O> ? O : S extends Shape ? Infer<S> : never

export interface ConfigInputSpec<S extends ConfigInput> {
  readonly file: string
  readonly schema: S
}

/** The type of a plugin with no config. */
export type NoConfig = StandardSchemaV1<unknown, Record<string, never>>

type WithConfigInput<D, S extends ConfigInput> = Omit<D, 'kind' | 'config'> & { readonly config?: ConfigInputSpec<S> }

const isStandardSchema = (value: ConfigInput): value is StandardSchemaV1 => '~standard' in value

/** Wraps a bare shape with `schema()`; a Standard Schema passes through. Core only ever sees Standard Schema. */
export function toConfigSpec<S extends ConfigInput>(spec: ConfigInputSpec<S>): PluginConfigSpec<ConfigOf<S>> {
  const { schema: input } = spec
  if (isStandardSchema(input)) return spec as PluginConfigSpec<ConfigOf<S>>
  const compiled: StandardSchemaV1 = schema(input)
  return { ...spec, schema: compiled as StandardSchemaV1<unknown, ConfigOf<S>> }
}

function withSchema<D extends { readonly config?: ConfigInputSpec<ConfigInput> }>(def: D) {
  return def.config === undefined ? def : { ...def, config: toConfigSpec(def.config) }
}

const bindPlugin = definePluginFor<HarakaHooks>()
const bindCheck = defineCheckFor<HarakaHooks, HarakaNeeds>()
const bindPolicy = definePolicyFor<HarakaHooks>()

export function definePlugin<const S extends ConfigInput = NoConfig>(
  def: WithConfigInput<PluginDefinition<HarakaHooks, ConfigOf<S>>, S>,
): PluginDefinition<HarakaHooks, ConfigOf<S>> {
  return bindPlugin<ConfigOf<S>>(withSchema(def) as Omit<PluginDefinition<HarakaHooks, ConfigOf<S>>, 'kind'>)
}

export function defineCheck<
  F extends Findings,
  Need extends NeedKey<HarakaNeeds> = never,
  const S extends ConfigInput = NoConfig,
  P extends CheckPhase<HarakaHooks> = CheckPhase<HarakaHooks>,
>(
  def: WithConfigInput<CheckDefinition<HarakaHooks, HarakaNeeds, F, Need, ConfigOf<S>, P>, S>,
): CheckDefinition<HarakaHooks, HarakaNeeds, F, Need, ConfigOf<S>, P> {
  return bindCheck<F, Need, ConfigOf<S>, P>(
    withSchema(def) as Omit<CheckDefinition<HarakaHooks, HarakaNeeds, F, Need, ConfigOf<S>, P>, 'kind'>,
  )
}

export function definePolicy<
  const S extends ConfigInput = NoConfig,
  P extends CheckPhase<HarakaHooks> = CheckPhase<HarakaHooks>,
>(
  def: WithConfigInput<PolicyDefinition<HarakaHooks, ConfigOf<S>, P>, S>,
): PolicyDefinition<HarakaHooks, ConfigOf<S>, P> {
  return bindPolicy<ConfigOf<S>, P>(withSchema(def) as Omit<PolicyDefinition<HarakaHooks, ConfigOf<S>, P>, 'kind'>)
}
