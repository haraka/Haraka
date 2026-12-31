import type { ConfigLoader } from '@haraka/config/schema'
import {
  type AnyPluginDefinition,
  type KernelPlugin,
  loadPlugins,
  type Logger,
  parsePluginsFile,
  ServiceRegistry,
} from '#core'
import { renameV3Plugins, v3Fallbacks } from '#v3'
import { certStoresExtensionPoint } from '#core'
import { adminRoutesExtensionPoint } from '../server.ts'
import { builtinPlugins } from '../create-server.ts'
import type { PackageExtension } from '../extension.ts'
import { pluginConfig } from '../plugin-config.ts'
import { resolveHarakaImports } from '../plugin-imports.ts'
import { registerCoreBackup } from './contributors.ts'
import { backupContributorsExtensionPoint, type BackupContributors } from './types.ts'

async function pluginsText(loader: ConfigLoader): Promise<string> {
  const raw = ((await loader.raw('plugins', 'binary')) as unknown) ?? ''
  if (Array.isArray(raw)) return raw.join('\n')
  return Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
}

/**
 * The contributors a process without a server can see: the `haraka` package's own, those the extensions register at
 * boot, and those of the plugins in `config/plugins` that extend `haraka` (their `setup` runs here, with the
 * extension points it needs published and nothing else started). A plugin whose setup fails is skipped with a
 * warning, as is one that cannot be found; a store they were to cover is then reported as having no contributor.
 * Resolves to the names of the plugins skipped and the step that stops the others.
 */
export async function discoverBackupContributors(o: {
  readonly loader: ConfigLoader
  readonly configDir: string
  readonly root: string
  readonly extensions: readonly PackageExtension[]
  readonly log: Logger
  readonly into: BackupContributors
}): Promise<{ readonly unavailable: readonly string[]; stop(): Promise<void> }> {
  const registry = new ServiceRegistry()
  registry.publish('haraka', backupContributorsExtensionPoint, o.into)
  // plugins that add to what a server offers must not fail here for lack of the point
  registry.publish('haraka', adminRoutesExtensionPoint, { add: () => undefined })
  registry.publish('haraka', certStoresExtensionPoint, { add: () => undefined })
  registerCoreBackup(o.into)
  for (const e of o.extensions) e.boot?.(registry)

  const file = renameV3Plugins(
    parsePluginsFile(await pluginsText(o.loader)),
    () => undefined,
    () => false,
  )
  resolveHarakaImports()
  const builtins = await builtinPlugins(o.configDir, new Set(file.bindings.map((b) => b.plugin)), o.extensions)
  // a plugin that cannot be found or loaded is one warning: it may add nothing a backup needs, and a restore fails
  // only when the set names a contributor that no loaded plugin registered
  const loaded: KernelPlugin[] = []
  const unavailable: string[] = []
  for (const binding of file.bindings) {
    try {
      const one = await loadPlugins({
        file: { ...file, bindings: [binding] },
        root: o.root,
        byValue: [],
        builtins,
        ...v3Fallbacks,
        config: pluginConfig(o.loader),
      })
      for (const p of one.plugins) loaded.push(p)
    } catch (err) {
      unavailable.push(binding.plugin)
      o.log.warn(`backup: plugin ${binding.plugin} is skipped: ${(err as Error).message}`)
    }
  }
  const shutdown: (() => unknown)[] = []
  const controller = new AbortController()
  const seen = new Set<AnyPluginDefinition>()
  for (const p of loaded) {
    const def = p.definition
    if (seen.has(def) || def.setup === undefined || !def.extends?.includes('haraka')) continue
    seen.add(def)
    try {
      await def.setup({
        log: o.log.child({ scope: 'boot', origin: def.name }),
        config: p.config as never,
        services: registry,
        signal: controller.signal,
        provideService: (ref, impl) => registry.provide(ref, impl, def.name),
        extensionPoint: (point) => registry.extensionPoint(def.name, def.extends ?? [], point),
        onShutdown: (step) => void shutdown.push(step),
        onReload: () => undefined,
      })
    } catch (err) {
      unavailable.push(def.name)
      o.log.warn(`backup: plugin ${def.name} is skipped: ${(err as Error).message}`)
    }
  }
  return {
    unavailable,
    async stop() {
      controller.abort()
      for (const step of shutdown.toReversed()) await step()
    },
  }
}
