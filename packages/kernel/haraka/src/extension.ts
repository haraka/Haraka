/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import type { ConfigLoader } from '@haraka/config/schema'
import type { AnyPluginDefinition, HookInfo, Logger, ServiceRegistry } from '#core'
import type { CliIo } from './cli.ts'
import type { ServiceFactory } from './service.ts'

/** A CLI subcommand: the arguments after its name; resolves to the exit code. */
export type CliCommand = (args: readonly string[], io: CliIo) => Promise<number>

/**
 * What a package adds to `haraka`: haraka-suite adds the store, local delivery, IMAP, DAV and their
 * commands. `haraka` imports no extension; the extension's package passes itself to `createServer` and `main`.
 */
export interface PackageExtension {
  readonly name: string
  /** Printed by `haraka --version` after haraka's own. */
  readonly version?: string
  /** Hook-table entries of the hooks its services fire. */
  readonly hooks?: Readonly<Record<string, HookInfo<never>>>
  /** Built-in plugins by config/plugins name; each is imported only when config/plugins names it. */
  readonly plugins?: Readonly<Record<string, () => Promise<AnyPluginDefinition>>>
  /** CLI subcommands by name, and their usage lines. */
  readonly commands?: Readonly<Record<string, CliCommand>>
  readonly usage?: string
  /**
   * Per server, before the plugins load: publishes the extension's extension points and returns its service
   * factories by `config/services` name.
   */
  boot?(registry: ServiceRegistry): Readonly<Record<string, ServiceFactory>>
  /**
   * For `config check`: the listeners of its configured `service` that no `[listener:<name>]` section configures,
   * `<name> <address>`, or `<name> off` for one the config turns off.
   */
  listeners?(service: string, loader: ConfigLoader): Promise<readonly string[]>
  /**
   * Under a supervisor (smtp.ini `nodes` > 0), once before the workers start: a process the workers share. Resolves
   * to its stop step, or null.
   */
  beforeWorkers?(input: {
    readonly loader: ConfigLoader
    readonly root: string
    readonly services: readonly string[]
    readonly log: Logger
  }): Promise<(() => Promise<void>) | null>
}

export { adminClient } from './admin-client.ts'
export { type CliIo, configDir, main, runCli, unreadable } from './cli.ts'
export { connectionSchema, httpSchema } from './config.ts'
export { REFUSE, targetHook, VERDICT } from './hook-table.ts'
export { firstProcess, supervisedWorker } from './supervisor.ts'
export { usageFor, wantsHelp } from './usage.ts'
export { admin } from './v3-cli.ts'

export {
  SUITE_COMMANDS,
  SUITE_HINT,
  SUITE_PLUGINS,
  SUITE_SERVICES,
  type SuiteCommand,
  type SuitePlugin,
} from './suite-names.ts'
