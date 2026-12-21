export * from './protocol.ts'
export * from './errors.ts'
export * from './sharing.ts'
export { jmapConfigShape, type JmapConfig } from './config.ts'
export {
  anyOf,
  type Authenticator,
  directoryAuthenticator,
  principalFromDirectory,
  tokenAuthenticator,
} from './auth.ts'
export { createJmapServer, type JmapFilesOptions, type JmapServer, type JmapServerOptions, PATHS } from './server.ts'
export {
  jmapService,
  jmapService as service,
  jmapServerRef,
  jmapServiceFactory,
  type JmapServiceOptions,
  webAuthenticator,
} from './service.ts'
export { type WebAuthLike, webAuthRef } from './web-auth-ref.ts'
export { principalIdOf, type UsersDirectory, usersDirectory } from './standalone.ts'
export { jmapUserOf } from './server.ts'
export { serveJmap, toRequest, writeResponse } from './node.ts'
export { defaultRoute, directoryRoute, type DomainLookup, type SubmissionRoute } from './mail/submission.ts'
export { VACATION_DEFAULT } from './mail/vacation.ts'
export { METADATA_ROOT } from './account.ts'
export type { SchedulingSender } from './calendars/gw.ts'
