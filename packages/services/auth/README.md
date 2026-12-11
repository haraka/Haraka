# @haraka/auth

Authentication and the account directory: the SASL service every protocol uses, the directory (SQLite, Postgres or
read-only LDAP), web sessions, passkeys and the directory admin API. The `auth` service (`config/services` line
`@haraka/auth`) runs in the server process and provides its services by ref. The SASL engine, password hashing and
the directory interface live in `@haraka/sasl`, which this package re-exports.

## What it does

- SASL mechanisms PLAIN, LOGIN, SCRAM-SHA-256, SCRAM-SHA-256-PLUS (`tls-exporter`, `tls-server-end-point`),
  OAUTHBEARER, XOAUTH2, CRAM-MD5 (off unless `cram_md5`), EXTERNAL (verified TLS client certificates only).
- One `Authenticator` for every protocol: ban throttle, disabled principals, app-password scopes, the TOTP rule
  (accounts with TOTP use app passwords for IMAP/SMTP/POP3), authzid (same principal only, unless `impersonation`), failure sinks. A login,
  password or authzid with a control character (RFC 4013 §2.3: C0, DEL) fails as `malformed` with every
  mechanism and protocol, counted against the IP.
  No mechanism is offered before TLS (SMTP STARTTLS, IMAP STARTTLS, POP3 STLS) unless `plaintext_without_tls`.
- Passwords: scrypt PHC strings (`$scrypt$ln=15,r=8,p=1$…`), OpaqueString normalisation, rehash on new parameters;
  setting a password also stores SCRAM-SHA-256 keys.
- Directory: principals (individual, group, list, shared, resource), domains (local, relay, alias, catch-all),
  aliases, RFC 5233 subaddressing, list command addresses (`team-subscribe@` is list `team@`, see `@haraka/lists`), tenants, quotas, roles, app passwords, TOTP secrets (sealed with AES-256-GCM when
  `secret_key` is set), SCRAM keys. SQLite and Postgres share one SQL schema and implementation.
- Sharing (docs/reference/sharing.md §2): `directoryPrincipals(directory)` is the `PrincipalResolver` the store's
  `SharingService` reads (ids, accounts, logins, addresses and aliases, `$group`, transitive groups 8 deep, a
  tenant's principals); shared principals (support@) never authenticate, with any mechanism. Admin API
  `/api/v1/accounts/:account/shares[/:grantee]` and `/sharing-settings` manage account shares (owners, admins).
- Read-only LDAP directory (users, groups, addresses), routable beside the internal directory by domain
  (`routedDirectory`).
- OIDC: verifies JWTs from one issuer (discovery, JWKS, `iss`/`aud`/`exp`, scope) for OAUTHBEARER, XOAUTH2 and
  Bearer requests.
- Web sessions at `/auth` (`login`, `token`, `logout`, `session`, `password`, `sign-out-everywhere`, `totp/*`,
  `webauthn/*`): cookie, Bearer and Basic, CSRF checks (also on cookie WebSocket handshakes), idle and absolute
  lifetimes. Basic needs the client's IP and TLS, or a loopback peer.
- Credential changes: every one (password set or reset, TOTP enrolled or removed, passkey or app password revoked,
  account disabled or deleted, sign out everywhere; admin API, `/auth` and CLI) goes through
  `Credentials.changed(principal, change, { keep, revokeAppPasswords })`. It starts a new credential generation: web
  sessions (except the one that made the change), OAuth grants and password or token logins made before end; app
  passwords stay, and revoking one ends only what it opened. Sign out everywhere also revokes every app password, and
  so does a password change with `revokeAppPasswords: true` (`POST /auth/password`, `PUT
  /api/v1/directory/principals/:id/password`) or `user passwd --revoke-app-passwords`; the log line records
  `app-passwords=kept|revoked` for every password change.
  `Authenticator.current(identity)` / `SaslService.holds(identity)` tell whether a login still holds; IMAP and JMAP
  push channels ask on each change (`credentialEventsRef`, in process) and every 60 s.
- LDAP: an unknown login makes the LDAP server do what a wrong password does (the same searches, then a bind on a
  fresh connection for a non-existent DN).
- `WebAuth.verifyRequest(request, info, signal, { appPasswords })`: app passwords, and tokens made from them, are
  accepted only with `appPasswords: true` (JMAP, DAV); every other route refuses them (403 `app-password-not-allowed`).
- Passkeys (WebAuthn): registration (discoverable credentials) and passwordless sign-in without a username;
  CBOR/COSE/assertion checks on `node:crypto` (ES256, EdDSA, RS256).
- Admin API: `/api/v1/directory/*` (incl. `POST principals/:id/sign-out-everywhere`), `/api/v1/me/*`,
  `/api/v1/bans/*` with operator, tenant and user scopes; every
  change is logged under `[admin]`. A tenant admin writes only its tenant's addresses (incl. `*@domain`), logins in
  address form and members. The directory refuses a login equal to another principal's address and the reverse.
  `POST principals` creates the new principal's account in the store with the default mailboxes. `DELETE
  principals/:id` first deletes its store data (`SharingService.deletePrincipal`: mail, search index, Sieve scripts,
  calendars, contacts, shares both ways); a legal hold answers `409 conflict` and keeps the principal, and a routed
  LDAP principal `405 read-only-directory`.
- OAuth 2.1 authorization server for Haraka's own resources (the MCP endpoint): RFC 8414 metadata at
  `/.well-known/oauth-authorization-server`, `/oauth/authorize` (sign-in with the web session, consent page),
  `/oauth/token` (code with PKCE S256 only, refresh tokens rotated; a replayed code or refresh token ends the grant),
  `/oauth/register` (RFC 7591, 20 per address per hour), `/oauth/revoke` (RFC 7009), client ID metadata documents
  (fetched with core's `publicFetch`: public addresses only; 64 KiB), RFC 9207 `iss`. Resources must be on this server's origin. Grants (connected applications) at
  `/api/v1/me/oauth/grants` (the user's) and `/api/v1/oauth/grants?principal=` (operators); `DELETE …/<id>` revokes.
- `directoryBasic(directory, log)`: HTTP Basic through the `Authenticator` for services without `WebAuth`.
- Creates the ban service (`@haraka/ban`) over the chosen KV store.
- Bootstrap: on first start with an empty directory, creates the `[bootstrap]` operator and imports an accounts file.
  Workers (`smtp.ini nodes > 0`) and cluster nodes starting together: the first to create a principal seeds it.
- Directory CLI. `user del` asks the running server to delete the principal's store data first (the suite's
  `haraka auth`; `DELETE /api/v1/store/principals/:id/data` with the admin token) and stops on a refusal.
- Every credential check publishes `haraka:auth` (protocol, mechanism, `ok` or the failure reason; never the user)
  for the metrics (docs/METRICS.md).
- Impersonation (`[main] impersonation = true`, off by default; for mailbox migration with imapsync): a SASL PLAIN
  authzid may name another user on IMAP, POP3 and ManageSieve, never SMTP or HTTP. An operator may act as any user,
  a tenant-admin as its own tenant's users except operators. The session is the target's (mailbox, Sieve scripts);
  each such login logs one notice line (`impersonating=`, protocol, IP) and publishes `haraka:auth:impersonation`. It
  holds while the operator's login holds and the operator may still act as the user.

## Public API

- Service: `service` / `authServiceFactory` (the `ServiceFactory`), `createAuthService(ctx, seams?)`. Provides
  `saslServiceRef` (`auth.sasl`), `directoryServiceRef` (`auth.directory`), `webAuthServiceRef` (`auth.web`),
  `credentialEventsRef` (`auth.credentials`),
  `oauthServiceRef` (`auth.oauth`, unless `[oauth] enabled = false`), and,
  when bans are enabled, `authFailureSinkRef` (`auth.failures`) and `banServiceRef`. Uses `kvServiceRef` when
  `[kv] backend = auto` and the server has one. HTTP mounts: `/auth`, `/api/v1/directory`, `/api/v1/me`,
  `/api/v1/bans`, and with OAuth `/oauth`, `/.well-known/oauth-authorization-server`, `/api/v1/me/oauth`,
  `/api/v1/oauth`. Health: `auth.directory`.
- Extension points: `saslMechanismsExtensionPoint`, `directoryBackendsExtensionPoint`.
- SASL: `createSaslService`, `Authenticator`, the mechanism constructors (`plainMechanism`, `loginMechanism`,
  `scramMechanism`, `oauthBearerMechanism`, `xoauth2Mechanism`, `cramMd5Mechanism`, `externalMechanism`),
  `channelBindings`, the SCRAM and CRAM-MD5 helpers.
- Directory: `SqlDirectory`, `migrate`, `openSqliteDb`, `openPostgresDb`, `createLdapDirectory`, `routedDirectory`,
  `resolveAddress`, `splitAddress`, `DirectoryError`, the SQL KV table; types `DirectoryBackend`, `DirectoryAdmin`,
  `AddressResolution`, `AuthFailureSink`.
- Passwords and factors: `hashPassword`, `verifyPassword`, `needsRehash`, `preparePassword`, `DEFAULT_SCRYPT`,
  `newTotpSecret`, `verifyTotp`, `totpUri`, `hotp`, `seal`/`unseal`, `verifyRegistration`, `verifyAssertion`.
- Web: `WebAuth`, `SessionStore`, `AdminApi`, `createOidcVerifier`.
- OAuth: `OAuthServer` (`registerResource`, `verifyAccessToken`, `listGrants`, `revokeGrant`), `canonicalResource`,
  `validRedirectUri`; types `OAuthResource`, `OAuthGrant`, `OAuthClient`, `VerifiedToken`.
- Config: `authConfigShape`, `authConfigSchema`.
- CLI: `runAuthCli`, `AUTH_USAGE`:

```sh
node packages/services/auth/src/cli.ts -c <config-dir> user add alice@example.com --password-stdin --operator
node packages/services/auth/src/cli.ts -c <config-dir> user role bob@example.com --add operator --remove tenant-admin
# user passwd|enable|disable|del|sign-out-everywhere|list, domain add|list, alias add|del, app-password, resolve
# user list: name, kind, status, addresses, then the roles when it has any
# (passwd, disable, del and sign-out-everywhere end the running server's sessions through the shared KV;
#  passwd --revoke-app-passwords also revokes every app password)
# a bad command prints the usage before anything is opened: no config load, no directory database
```

## Configuration

`auth.ini` (restart to apply changes), plus `ban.ini` (see `@haraka/ban`):

| Section       | Keys (defaults)                                                                                                                                                                                                                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`      | `mechanisms` (`SCRAM-SHA-256-PLUS SCRAM-SHA-256 PLAIN LOGIN OAUTHBEARER XOAUTH2`), `secret_key`, `cram_md5` (false), `plaintext_without_tls` (false), `totp_blocks_passwords` (true), `impersonation` (false), `server_secret`, `scram_iterations` (16384), `scrypt_cost` (15), `separators` (`+`) |
| `[directory]` | `backend` (`sqlite`, or `postgres` with `@haraka/postgres` installed, `ldap`), `path` (`data/directory.sqlite`), `url`, `schema` (`haraka_directory`)                                                                                                                                                                                |
| `[ldap]`      | `url`, `start_tls` (false), `ca`, `bind_dn`, `bind_password`, `base_dn`, `domains`, `user_filter`, `address_filter`, `group_filter`, `principal_filter`, `disabled_filter`, `email_attributes`, `timeout` (5s), `cache_ttl` (60s)                                                                  |
| `[kv]`        | `backend` (`auto`, or `sql`, `memory`, `redis`), `redis_url` (`redis://` only)                                                                                                                                                                                                                     |
| `[oidc]`      | `issuer`, `audience` (required with an issuer), `jwks_uri`, `username_claim` (`email`), `required_scope`                                                                                                                                                                                           |
| `[web]`       | `cookie_name` (`__Host-haraka_session`), `idle` (8h), `absolute` (30d), `allow_basic` (true), `origins`, `issuer` (`Haraka`), `min_password_length` (8), `rp_id`                                                                                                                                   |
| `[oauth]`     | `enabled` (true), `issuer` (empty = each request's origin), `access_ttl` (1h), `refresh_ttl` (30d), `dynamic_registration` (true), `client_metadata_documents` (true)                                                                                                                              |
| `[bootstrap]` | `operator` (an RFC 5321 address with a domain), `password`, `accounts` (JSON file imported into an empty directory)                                                                                                                                                                                |

## Standards

RFC 4422 (SASL), 4616 (PLAIN), draft-murchison-sasl-login, 5802 and 7677 (SCRAM-SHA-256), 5929 and 9266 (channel
binding), 7628 (OAUTHBEARER), Google XOAUTH2, 2195 (CRAM-MD5), 8265 (OpaqueString), 5233 (subaddressing), 4226 and
6238 (HOTP/TOTP), 6265bis (cookies), 9457 (problem details), 4515 (LDAP filters), W3C WebAuthn (attestation `none`),
draft-ietf-oauth-v2-1-13, RFC 7636 (PKCE), 8414, 8707, 9207, 7591, 7009, draft-ietf-oauth-client-id-metadata-document-00,
8252 (loopback redirects).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/ban`; `jose`, `ldapts`; `@haraka/postgres` when
  installed (`backend = postgres`).
- Used by: `haraka`, `imap`, `pop3`, `managesieve`, `jmap`, `dav`, `deliver`, `sieve`, `outbound`, `plugin-bundled`,
  `autoconfig`, `onboard`, `bundle`; `admin-ui` tests run against it.

## Tests

```sh
node --test 'packages/services/auth/test/**/*.test.ts'
```

The Postgres, Valkey and OpenLDAP tests start their own containers (Docker). `conformance/auth/directory-kit.ts` runs
on SQLite and Postgres; `server.test.ts` composes the real server.

## Limits and gaps

- TOTP secrets are sealed only when `[main] secret_key` is set; passkey attestation statements are not verified.
- The admin audit trail is log lines only.
- `auth.ini` changes need a restart.
- Web login over plain HTTP is not refused (Basic is, except from a loopback peer).

Details: [docs/reference/auth-api.md](../../../docs/reference/auth-api.md).
