export * from './config.ts'
export * from './socket.ts'
export { MilterConnection } from './milter/client.ts'
export { milterPlugin } from './milter/plugin.ts'
export * as milterProtocol from './milter/protocol.ts'
export { PolicyClient } from './policy/client.ts'
export { closePolicyClients, policyPlugin } from './policy/plugin.ts'
export { mtaHooksPlugin } from './mtahooks/plugin.ts'
export { applyPatch, PatchError } from './mtahooks/patch.ts'
export { invalidPatch, unsentRead } from './mtahooks/validate.ts'

import { milterPlugin } from './milter/plugin.ts'
import { mtaHooksPlugin } from './mtahooks/plugin.ts'
import { policyPlugin } from './policy/plugin.ts'

/** The native plugins of this package, for the server's built-in list; each loads only when config/plugins names it. */
export const externalPlugins = [milterPlugin, policyPlugin, mtaHooksPlugin]
