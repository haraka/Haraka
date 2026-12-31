/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
export type * from './compat.ts'
export * from './runner.ts'
export { Connection, createConnection, projectConfig } from './connection.ts'
export { Transaction, createTransaction } from './transaction.ts'
export { Plugin, bundledPluginsDir, loadAndCompile, registry, newGlobals } from './plugin.ts'
export { logger, pluginConsole } from './logger.ts'
export { LegacyAddress, detectShape, toShape } from './address.ts'
export * as outbound from './outbound.ts'
export * as domains from './domains.ts'
export {
  bounceParams,
  deferredParams,
  deliveredParams,
  HMailItem,
  hmailFor,
  InvalidQueueAddress,
  mxHost,
  mxHosts,
} from './hmail.ts'
export { connectionContext, runPhase } from './phase.ts'
export { bindCompat, legacyDecision, legacyDefinition } from './bridge.ts'
export { renameV3Plugins, v3Renamed } from './renamed.ts'
export { pluginMissing, v3Fallbacks } from './fallbacks.ts'
