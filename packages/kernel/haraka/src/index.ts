/** The plugin-author entry: `import { definePlugin, defineCheck, accept, reject } from 'haraka'` (00 §4.2). */
export * from '#core'
export { schema, type Infer, type Shape } from '@haraka/config/schema'
export type * from './hooks.ts'
export {
  definePlugin,
  defineCheck,
  definePolicy,
  toConfigSpec,
  type ConfigInput,
  type ConfigOf,
  type NoConfig,
} from './define.ts'
export type * from './server.ts'
export type * from './service.ts'
export {
  adminRoutesExtensionPoint,
  adminTokenRef,
  httpDispatchRef,
  operatorAuthRef,
  plainHttpRef,
  sendRightsRef,
} from './server.ts'
export * from './backup/types.ts'
export { createServer } from './create-server.ts'
export { configDirOf, readSmtpConfig } from './config.ts'
export { type AddressOptions, buildAddress, parseAddress } from './address.ts'
export { v3HeadersDecoded } from './legacy/headers-decoded.ts'
export { systemResolver, systemServers } from './dns.ts'
export { parseRequestUrl } from './http.ts'
