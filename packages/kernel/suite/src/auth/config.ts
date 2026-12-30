import { type Infer, type Shape, schema } from '@haraka/config/schema'

/** `auth.ini`. Durations are milliseconds once validated. */
export const authConfigShape = {
  main: {
    /**
     * Advertisement order. CRAM-MD5 also needs `cram_md5` (06 M16: off by default); EXTERNAL (verified TLS client
     * certificates) is offered only on connections that have one.
     */
    mechanisms: 'list=SCRAM-SHA-256-PLUS SCRAM-SHA-256 PLAIN LOGIN OAUTHBEARER XOAUTH2',
    /** Seals TOTP secrets in the directory (AES-256-GCM, key derived from this). Keep it: sealed secrets need it. */
    secret_key: 'secret?',
    /** Keep CRAM-MD5 contexts (password-equivalent for CRAM-MD5) when passwords are set. */
    cram_md5: 'bool=false',
    /** 06 M16: any SASL mechanism, IMAP LOGIN and POP3 PASS only after TLS. */
    plaintext_without_tls: 'bool=false',
    /** An account with TOTP enrolled uses app passwords for IMAP/SMTP/POP3. */
    totp_blocks_passwords: 'bool=true',
    /**
     * A SASL PLAIN authzid may name another user on IMAP, POP3 and ManageSieve: operators any user, a tenant-admin
     * its tenant's users (mailbox migration with imapsync). Never SMTP.
     */
    impersonation: 'bool=false',
    /** Keys SCRAM decoy salts for unknown users; generated and kept in the KV store when unset. */
    server_secret: 'secret?',
    /** PBKDF2 iterations of new SCRAM credentials. */
    scram_iterations: { type: 'int', default: 16384, min: 4096 },
    /** log2 of scrypt's N for new password hashes. */
    scrypt_cost: { type: 'int', default: 15, min: 10, max: 20 },
    /** RFC 5233 subaddress separators of a domain that sets none (LDAP: every domain). */
    separators: 'string=+',
  },
  directory: {
    /** Where users, domains and aliases live; `ldap` is read-only. */
    backend: 'enum:sqlite|postgres|ldap=sqlite',
    /** SQLite file; a relative path is relative to the working directory. */
    path: 'path=data/directory.sqlite',
    /** Postgres connection string. */
    url: 'secret?',
    /** Postgres schema of the directory tables. */
    schema: 'string=haraka_directory',
  },
  /** `backend = ldap`: read-only, users and groups from LDAP; mail domains listed here. */
  ldap: {
    /** `ldap://` or `ldaps://` server URL. */
    url: 'url?',
    /** StartTLS on an `ldap://` connection. */
    start_tls: 'bool=false',
    /** PEM CA bundle for ldaps/StartTLS; unset = the system CAs. */
    ca: 'path?',
    /** The read-only service account searches run as. */
    bind_dn: 'string?',
    /** The service account's password. */
    bind_password: 'secret?',
    /** Searches start here. */
    base_dn: 'string?',
    /** `example.com`, or `example.com:postmaster` for a catch-all. */
    domains: 'list=',
    /**
     * Finds a user by login; `{login}` is the escaped, lower-cased login. Unset: `uid` or `mail` of an inetOrgPerson.
     */
    user_filter: 'string?',
    /** Finds the user or group holding an address; `{address}` is the escaped, lower-cased address. */
    address_filter: 'string?',
    /** Finds the groups an entry is a member of; `{dn}` is the escaped member DN. */
    group_filter: 'string?',
    /** Entries that are users or groups; an id, a member DN or a password check reaches only these. */
    principal_filter: 'string?',
    /** `none` turns the disabled check off. */
    disabled_filter: 'string?',
    /** Attributes holding the addresses; unset: `mail`, `mailAlternateAddress`. */
    email_attributes: 'list=',
    /** Per operation and per TCP connect. */
    timeout: 'duration=5s',
    /** Lookups are reused this long; password checks never are. */
    cache_ttl: 'duration=60s',
    /**
     * Lookups kept, least recently used dropped first. A repeated directory walk is answered from here when this is
     * at least about 1.1 × the principals.
     */
    cache_size: { type: 'int', default: 20_000, min: 1 },
  },
  /**
   * Sessions, TOTP enrolments, bans and revocations. `auto`: the server's KV service, else the SQL directory's table.
   * `memory` evicts its oldest counters and sessions past 100,000 keys, never bans, locks or revocations. A Redis with
   * `maxmemory` set must use `maxmemory-policy noeviction`.
   */
  kv: {
    /** `redis` needs `redis_url`. */
    backend: 'enum:auto|sql|memory|redis=auto',
    /** `redis://` URL (`backend = redis`). */
    redis_url: 'secret?',
  },
  oidc: {
    /** OAUTHBEARER/XOAUTH2 and Bearer JWTs from this issuer; unset = off. */
    issuer: 'url?',
    /** Required with `issuer`: the `aud` values of tokens meant for this server. */
    audience: 'list=',
    /** The issuer's signing keys; unset: from its discovery document. */
    jwks_uri: 'url?',
    /** The token claim that names the user. */
    username_claim: 'string=email',
    /** A scope every accepted token must carry. */
    required_scope: 'string?',
  },
  web: {
    /** Name of the session cookie. */
    cookie_name: 'string=__Host-haraka_session',
    /**
     * A session that did not tick "Keep me signed in" (or send `remember` to `POST /auth/token`) ends after this long
     * unused, and a cookie ends when the browser closes. Use extends it, up to `absolute`.
     */
    idle: 'duration=8h',
    /** A session that did not tick "Keep me signed in" ends this long after login, used or not. */
    absolute: 'duration=30d',
    /**
     * A session that ticked "Keep me signed in" ends after this long unused. Use extends it, up to `remember_absolute`.
     */
    remember_idle: 'duration=30d',
    /**
     * A session that ticked "Keep me signed in" ends this long after login, used or not. Its cookie lives this long,
     * fixed at sign-in, so the cookie never outlives the session.
     */
    remember_absolute: 'duration=180d',
    /** HTTP Basic (an app password) on the web APIs. */
    allow_basic: 'bool=true',
    /** Extra origins allowed to send cookie-authenticated writes (the webmail's, if on another origin). */
    origins: 'list=',
    /** The name authenticator apps (TOTP) and passkeys (WebAuthn relying party) show. */
    issuer: 'string=Haraka',
    /** Shortest password a user may set. */
    min_password_length: { type: 'int', default: 8, min: 1 },
    /** WebAuthn relying party id (a registrable domain suffix of the web host); unset = the request's host. */
    rp_id: 'host?',
  },
  /** OAuth 2.1 authorization server for Haraka's own resources (the MCP endpoint). */
  oauth: {
    /** Run the OAuth authorization server. */
    enabled: 'bool=true',
    /** Issuer URL (`https://mail.example.com`); empty = each request's origin. */
    issuer: 'string=',
    /** Access token lifetime. */
    access_ttl: 'duration=1h',
    /** Refresh token lifetime. */
    refresh_ttl: 'duration=30d',
    /** RFC 7591 registration (most MCP clients in 2026 still use it). */
    dynamic_registration: 'bool=true',
    /** Client ID metadata documents: an https client_id is fetched from the web. */
    client_metadata_documents: 'bool=true',
  },
  /** First start with an empty directory: create this operator. */
  bootstrap: {
    /** Login of the operator created on first start. */
    operator: 'email?',
    /** The operator's password. */
    password: 'secret?',
    /** JSON `{ domains: [...], accounts: [{ login, password, aliases?, roles? }] }`, imported into an empty directory. */
    accounts: 'path?',
  },
} as const satisfies Shape

export type AuthConfig = Infer<typeof authConfigShape>
export const authConfigSchema = schema(authConfigShape)
