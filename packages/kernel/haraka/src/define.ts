import { schema, type Infer, type Shape } from '@haraka/config/schema'
import {
  type CheckDefinition,
  type CheckPhase,
  defineCheckFor,
  definePluginFor,
  definePolicyFor,
  type Findings,
  type ConfigFileFormat,
  type NeedKey,
  type PluginConfigSpec,
  type PluginDefinition,
  type PluginFileSpec,
  type PolicyDefinition,
  type StandardSchemaV1,
} from '#core'
import type { HarakaHooks, HarakaNeeds } from './hooks.ts'

/** A plugin's config schema: a bare config DSL shape, or any Standard Schema (zod, valibot, arktype). */
export type ConfigInput = Shape | StandardSchemaV1

export type ConfigOf<S> = S extends StandardSchemaV1<unknown, infer O> ? O : S extends Shape ? Infer<S> : never

/** One extra file of a plugin; `schema` takes the same kinds as the main file's and checks ini, json, yaml and hjson. */
export interface FileInput {
  readonly file: string
  readonly format: ConfigFileFormat
  readonly required?: boolean
  readonly schema?: ConfigInput
}

export type FilesInput = { readonly [name: string]: FileInput }

/** The type of a plugin without extra files. */
export type NoFiles = Record<never, never>

/** What `ctx.config.files.<name>` holds, by format; a file with a schema has the schema's output type. */
export type FileValue<E extends FileInput> = E extends { readonly schema: infer S extends ConfigInput }
  ? ConfigOf<S>
  : E['format'] extends 'list' | 'data'
    ? readonly string[]
    : E['format'] extends 'value'
      ? string | null
      : unknown

/** The main file's type, with `files` when the plugin declares extra files. */
export type ConfigWithFiles<S, F extends FilesInput> = [keyof F] extends [never]
  ? ConfigOf<S>
  : ConfigOf<S> & { readonly files: { readonly [K in keyof F]: FileValue<F[K]> } }

export interface ConfigInputSpec<S extends ConfigInput, F extends FilesInput = NoFiles> {
  readonly file: string
  readonly schema: S
  /** The plugin's other files. `files` is a reserved section name of `schema`. */
  readonly files?: F
  /** The plugin's own config dir (a path or a `file:` URL): read under the operator's files, key by key. */
  readonly defaults?: string | URL
}

/** The type of a plugin with no config. */
export type NoConfig = StandardSchemaV1<unknown, Record<string, never>>

type WithConfigInput<D, S extends ConfigInput, F extends FilesInput> = Omit<D, 'kind' | 'config'> & {
  readonly config?: ConfigInputSpec<S, F>
}

const isStandardSchema = (value: ConfigInput): value is StandardSchemaV1 => '~standard' in value

/** Wraps a bare shape with `schema()`; a Standard Schema passes through. Core only ever sees Standard Schema. */
const compile = (input: ConfigInput): StandardSchemaV1 => (isStandardSchema(input) ? input : schema(input))

export function toConfigSpec<S extends ConfigInput, F extends FilesInput = NoFiles>(
  spec: ConfigInputSpec<S, F>,
): PluginConfigSpec<ConfigWithFiles<S, F>> {
  const { files, ...rest } = spec
  if (files === undefined)
    return (isStandardSchema(spec.schema) ? spec : { ...spec, schema: compile(spec.schema) }) as never
  if (!isStandardSchema(spec.schema) && Object.hasOwn(spec.schema, 'files'))
    throw new Error(`config ${spec.file}: \`files\` is reserved for the plugin's other files; rename that section`)
  const entries = Object.entries(files).map(([name, entry]): [string, PluginFileSpec] => [
    name,
    { ...entry, schema: entry.schema === undefined ? undefined : compile(entry.schema) },
  ])
  return { ...rest, schema: compile(spec.schema), files: Object.fromEntries(entries) } as never
}

function withSchema<D extends { readonly config?: ConfigInputSpec<ConfigInput, FilesInput> }>(def: D) {
  return def.config === undefined ? def : { ...def, config: toConfigSpec(def.config) }
}

const bindPlugin = definePluginFor<HarakaHooks>()
const bindCheck = defineCheckFor<HarakaHooks, HarakaNeeds>()
const bindPolicy = definePolicyFor<HarakaHooks>()

export function definePlugin<const S extends ConfigInput = NoConfig, const X extends FilesInput = NoFiles>(
  def: WithConfigInput<PluginDefinition<HarakaHooks, ConfigWithFiles<S, X>>, S, X>,
): PluginDefinition<HarakaHooks, ConfigWithFiles<S, X>> {
  return bindPlugin<ConfigWithFiles<S, X>>(
    withSchema(def) as Omit<PluginDefinition<HarakaHooks, ConfigWithFiles<S, X>>, 'kind'>,
  )
}

export function defineCheck<
  F extends Findings,
  Need extends NeedKey<HarakaNeeds> = never,
  const S extends ConfigInput = NoConfig,
  P extends CheckPhase<HarakaHooks> = CheckPhase<HarakaHooks>,
  const X extends FilesInput = NoFiles,
>(
  def: WithConfigInput<CheckDefinition<HarakaHooks, HarakaNeeds, F, Need, ConfigWithFiles<S, X>, P>, S, X>,
): CheckDefinition<HarakaHooks, HarakaNeeds, F, Need, ConfigWithFiles<S, X>, P> {
  return bindCheck<F, Need, ConfigWithFiles<S, X>, P>(
    withSchema(def) as Omit<CheckDefinition<HarakaHooks, HarakaNeeds, F, Need, ConfigWithFiles<S, X>, P>, 'kind'>,
  )
}

export function definePolicy<
  const S extends ConfigInput = NoConfig,
  P extends CheckPhase<HarakaHooks> = CheckPhase<HarakaHooks>,
  const X extends FilesInput = NoFiles,
>(
  def: WithConfigInput<PolicyDefinition<HarakaHooks, ConfigWithFiles<S, X>, P>, S, X>,
): PolicyDefinition<HarakaHooks, ConfigWithFiles<S, X>, P> {
  return bindPolicy<ConfigWithFiles<S, X>, P>(
    withSchema(def) as Omit<PolicyDefinition<HarakaHooks, ConfigWithFiles<S, X>, P>, 'kind'>,
  )
}
