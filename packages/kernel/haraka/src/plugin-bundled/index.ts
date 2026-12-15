import type { AnyPluginDefinition } from '#core'
import { authBridgePlugin, authProxyPlugin } from './auth-proxy.ts'
import { flatFilePlugin } from './flat-file.ts'
import { lmtpPlugin } from './lmtp.ts'
import { builtInNotices } from './notices.ts'
import { preventCredentialLeaksPlugin } from './prevent-credential-leaks.ts'
import { smtpForwardPlugin } from './smtp-forward.ts'
import { smtpProxyPlugin } from './smtp-proxy.ts'
import { statusPlugin } from './status.ts'
import { toobusyPlugin } from './toobusy.ts'
import { vpopmaildPlugin } from './vpopmaild.ts'

export {
  authBridgePlugin,
  authBridgeSchema,
  authProxyPlugin,
  authProxySchema,
  parseHost,
  proxyAuth,
  proxyDirectory,
} from './auth-proxy.ts'
export { bodyTexts } from './body-text.ts'
export { valueFile } from './define.ts'
export { constrainSender, type FlatFileConfig, flatFileDirectory, flatFilePlugin, flatFileSchema } from './flat-file.ts'
export { type LmtpConfig, type LmtpTarget, lmtpPlugin, lmtpSchema } from './lmtp.ts'
export { BUILT_IN_NOTICES, builtInNotices } from './notices.ts'
export { preventCredentialLeaksPlugin } from './prevent-credential-leaks.ts'
export { type ForwardConfig, type ForwardRoute, forwardSchema, routeFor, smtpForwardPlugin } from './smtp-forward.ts'
export { smtpProxyPlugin } from './smtp-proxy.ts'
export { statusCommand, statusPlugin } from './status.ts'
export { type LagMeter, lagMeter, toobusyPlugin } from './toobusy.ts'
export {
  type VpopmaildConfig,
  type VpopmaildTarget,
  vpopmaildDirectory,
  vpopmaildLogin,
  vpopmaildPlugin,
  vpopmaildSchema,
  type VpopmaildVerdict,
} from './vpopmaild.ts'

/** Every native port, for the server's built-in list: each loads only when config/plugins names it. */
export function bundledPlugins(): AnyPluginDefinition[] {
  return [
    toobusyPlugin(),
    statusPlugin,
    smtpForwardPlugin(),
    smtpProxyPlugin(),
    lmtpPlugin,
    flatFilePlugin(),
    authProxyPlugin,
    authBridgePlugin,
    vpopmaildPlugin(),
    preventCredentialLeaksPlugin,
    ...builtInNotices,
  ]
}
