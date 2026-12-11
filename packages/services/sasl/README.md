# @haraka/sasl

The SASL engine every protocol authenticates through, split from `@haraka/auth` so `haraka` (the MTA) carries it
without the directory, web sessions or their dependencies. `@haraka/auth` re-exports all of it.

## What it does

- SASL mechanisms PLAIN, LOGIN, SCRAM-SHA-256(-PLUS), OAUTHBEARER, XOAUTH2, CRAM-MD5 and EXTERNAL over one
  `Authenticator` (throttle, disabled principals, app-password scopes, the TOTP rule, authzid, failure sinks), and
  `createSaslService`.
- Passwords: scrypt PHC strings and OpaqueString normalisation; SCRAM keys; CRAM-MD5 contexts.
- The directory interface (`DirectoryBackend`, `Principal`, …) and the refs `saslServiceRef`, `directoryServiceRef`,
  `authFailureSinkRef`, `authPolicyRef` (the server's auth.ini policy, which every auth plugin's `Authenticator` takes), with the extension points for mechanisms and directory backends.

The v3 `auth/*` plugins in `@haraka/plugin-bundled` build their `Authenticator` from it. `@haraka/auth`'s README
describes the behaviour in full.

## Depends on / used by

- Depends on: `@haraka/core`.
- Used by: `haraka`, `@haraka/auth`, `@haraka/outbound`, `@haraka/plugin-bundled`.
