import type { KernelPlugin } from '../kernel/plan.ts'
import type { AnyPluginDefinition } from '../plugin.ts'
import type { PluginBinding, PluginsFile } from '../scope.ts'
import { type PluginSource, type ResolveOptions, resolvePlugin } from './native.ts'

/** A binding's config snapshot and operator `[policy]` rules; the config loader supplies it. */
export interface BindingConfig {
  readonly config: unknown
  readonly rules?: Readonly<Record<string, string>>
}

export interface LoadPluginsOptions extends ResolveOptions {
  readonly file: PluginsFile
  readonly config?: (definition: AnyPluginDefinition, binding: PluginBinding) => Promise<BindingConfig>
  /** Wraps a v3 plugin as a definition the kernel can run (`@haraka/legacy`); without it v3 plugins are only listed. */
  readonly legacy?: (
    source: Extract<PluginSource, { kind: 'legacy' }>,
    binding: PluginBinding,
  ) => Promise<AnyPluginDefinition>
}

export interface LoadedPlugins {
  /** In config/plugins order, native and wrapped legacy plugins interleaved (00 §5.1). */
  readonly plugins: readonly KernelPlugin[]
  /** v3 plugins no `legacy` loader took. */
  readonly unloaded: readonly { readonly binding: PluginBinding; readonly source: PluginSource }[]
}

export async function loadPlugins(options: LoadPluginsOptions): Promise<LoadedPlugins> {
  const plugins: KernelPlugin[] = []
  const unloaded: { binding: PluginBinding; source: PluginSource }[] = []
  for (const binding of options.file.bindings) {
    const source = await resolvePlugin(binding, options)
    let definition: AnyPluginDefinition
    let bound = binding
    if (source.kind === 'native') definition = source.definition
    else if (options.legacy === undefined) {
      unloaded.push({ binding, source })
      continue
    } else {
      bound = { ...binding, legacy: true }
      definition = await options.legacy(source, bound)
    }
    const cfg = (await options.config?.(definition, bound)) ?? { config: {} }
    plugins.push({
      binding: bound,
      definition,
      config: cfg.config,
      ...(cfg.rules === undefined ? {} : { rules: cfg.rules }),
    })
  }
  return { plugins, unloaded }
}
