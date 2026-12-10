import type { ConfigLoader, ConfigSchema } from '@haraka/config/schema'
import type { AnyPluginDefinition, BindingConfig, KernelPlugin, PluginBinding } from '@haraka/core'

/**
 * The loader's `config` callback for `loadPlugins`: the definition's config file through its schema, plus the
 * operator's `[policy]` section of the same ini. A plugin without config gets `{}`.
 */
export function pluginConfig(loader: ConfigLoader) {
  return async (definition: AnyPluginDefinition, _binding: PluginBinding): Promise<BindingConfig> => {
    const spec = definition.config
    if (spec === undefined) return { config: {} }
    const handle = await loader.load(spec.file, spec.schema as ConfigSchema<unknown>)
    const raw = spec.file.endsWith('.ini')
      ? ((await loader.raw(spec.file, 'ini')) as Record<string, unknown> | undefined)
      : undefined
    const policy = raw?.policy as Readonly<Record<string, string>> | undefined
    return { config: handle.current().value, ...(policy === undefined ? {} : { rules: policy }) }
  }
}

/** Keeps a kernel binding on its config's latest snapshot: a swap reaches the next handler call (00 §3.2.5). */
export async function followConfig(loader: ConfigLoader, plugin: KernelPlugin): Promise<() => void> {
  const spec = plugin.definition.config
  if (spec === undefined) return () => undefined
  const handle = await loader.load(spec.file, spec.schema as ConfigSchema<unknown>)
  plugin.config = handle.current().value
  return handle.subscribe((next) => {
    plugin.config = next.value
  })
}
