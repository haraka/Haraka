import type { JsonWebKey } from 'node:crypto'
import type { AccountId, Cancellable, DomainName, PrincipalId, TenantId } from '#core'

export type PrincipalKind = 'individual' | 'group' | 'list' | 'shared' | 'resource' | 'domain' | 'tenant'

export interface Principal {
  readonly id: PrincipalId
  readonly kind: PrincipalKind
  readonly name: string
  readonly tenant: TenantId | null
  /** Individuals and shared mailboxes have one. */
  readonly account: AccountId | null
  readonly emails: readonly string[]
  readonly displayName?: string
  readonly disabled: boolean
  readonly quota?: Quota
  /** Group/list members. */
  readonly members?: readonly PrincipalId[]
  readonly memberOf?: readonly PrincipalId[]
  /** Admin API scopes beyond the user's own: `operator` (everything), `tenant-admin` (its tenant). */
  readonly roles?: readonly PrincipalRole[]
}

export type PrincipalRole = 'operator' | 'tenant-admin'

export interface Quota {
  /** RFC 9208 STORAGE in bytes; null = unlimited. */
  readonly storage: number | null
  readonly messages: number | null
  readonly mailboxes: number | null
}

export interface DomainInfo {
  readonly name: DomainName
  readonly tenant: TenantId | null
  /** `local`: mailboxes here; `relay`: accepted and forwarded; `alias`: rewritten to `aliasOf`. */
  readonly kind: 'local' | 'relay' | 'alias'
  readonly aliasOf?: DomainName
  readonly catchAll?: PrincipalId
  /**
   * RFC 5233 subaddress separators of a local domain: each character starts a tag (`+-`: `matt+news@` and `matt-news@`
   * reach `matt@`). Empty: no subaddresses. Absent: the server's (auth.ini `[main] separators`).
   */
  readonly separators?: string
}

/** How an address resolves at RCPT time and in the delivery step (07 §4.2). */
export type AddressResolution =
  | { readonly type: 'principal'; readonly principal: Principal; readonly detail: string | null }
  | { readonly type: 'alias'; readonly targets: readonly string[] }
  | {
      readonly type: 'list'
      readonly list: Principal
      readonly members: readonly string[]
      /** The subaddress (`team+subscribe@`), or the command a list command address (`team-subscribe@`) stands for. */
      readonly detail: string | null
      /** A list manager's command address (`team-subscribe@`): only a mailing list has one. */
      readonly commandAddress?: true
    }
  | { readonly type: 'forward'; readonly targets: readonly string[]; readonly keepCopy: boolean }
  | { readonly type: 'unknown' }

export interface StoredCredential {
  readonly kind: 'password-hash' | 'scram-sha-256' | 'cram-md5' | 'app-password' | 'totp' | 'webauthn'
  readonly id: string
  /** App passwords: which protocols may use it. */
  readonly scopes?: readonly string[]
  readonly label?: string
  readonly createdAt: number
  readonly lastUsedAt?: number
}

/**
 * The directory extension point (07 §4.3 `directory/`): internal (SQLite/Postgres), LDAP, SQL, OIDC. Accounts are not
 * config; they live here. A backend that cannot do an operation omits the optional method.
 */
export interface DirectoryBackend {
  readonly name: string
  readonly capabilities: {
    readonly write: boolean
    readonly scram: boolean
    readonly appPasswords: boolean
    readonly groups: boolean
    /** `resolveAddress` cuts subaddresses with each domain's separators itself: its caller must not cut again. */
    readonly subaddress?: boolean
  }
  principal(id: PrincipalId, signal?: Cancellable): Promise<Principal | null>
  /** Login name or email → principal. */
  lookup(login: string, signal?: Cancellable): Promise<Principal | null>
  /** The principal owning a store account (`Principal.account`). */
  principalByAccount?(account: AccountId, signal?: Cancellable): Promise<Principal | null>
  resolveAddress(address: string, signal?: Cancellable): Promise<AddressResolution>
  /** The RFC 5233 separators `resolveAddress` cuts with at `domain` (after alias hops); null: not a local domain. */
  separators?(domain: string, signal?: Cancellable): Promise<string | null>
  domain(name: string, signal?: Cancellable): Promise<DomainInfo | null>
  /** The local domain set up first (created first, or configured first); null: none. */
  firstDomain?(signal?: Cancellable): Promise<DomainName | null>
  verifyPassword(principal: PrincipalId, password: string, signal?: Cancellable): Promise<PasswordCheck>
  /** SCRAM stored key material (RFC 5802 StoredKey/ServerKey/salt/iterations). */
  scramSecrets?(principal: PrincipalId, mechanism: 'SCRAM-SHA-256', signal?: Cancellable): Promise<ScramSecrets | null>
  /** CRAM-MD5 (RFC 2195): the HMAC-MD5 inner and outer states (`cramMd5Contexts`), when the backend keeps them. */
  cramMd5?(principal: PrincipalId, signal?: Cancellable): Promise<string | null>
  verifyToken?(token: string, kind: 'oauthbearer' | 'xoauth2', signal?: Cancellable): Promise<PrincipalId | null>
  /**
   * Spends what `verifyPassword` spends, for a login that cannot succeed (unknown, disabled, not an individual), so
   * the time of an answer does not tell whether an account exists (RFC 4422 §9, RFC 5802 §9). `login` picks the
   * backend a routed directory would have asked.
   */
  decoyPassword?(login: string, password: string, signal?: Cancellable): Promise<void>
  credentials?(principal: PrincipalId, signal?: Cancellable): Promise<readonly StoredCredential[]>
  /** TOTP second factor for web logins (RFC 6238); `consume` refuses a time step at or below the last one used. */
  totp?: {
    secret(principal: PrincipalId, signal?: Cancellable): Promise<string | null>
    consume(principal: PrincipalId, step: number, signal?: Cancellable): Promise<boolean>
  }
  /** WebAuthn passkeys (W3C Web Authentication Level 2). */
  webauthn?: WebAuthnStore
  /** Admin API CRUD; present when `capabilities.write`. */
  admin?: DirectoryAdmin
  /** Read-only backends (LDAP): principals for share dialogs, as `DirectoryAdmin.listPrincipals`. */
  search?(
    query: PrincipalQuery,
    signal?: Cancellable,
  ): Promise<{ readonly items: readonly Principal[]; readonly next: string | null }>
  /** A caller that stops before `next` is null ends the search, so what it holds (a connection) is freed now. */
  endSearch?(cursor: string): void
}

export interface WebAuthnCredential {
  /** The credential id, base64url. */
  readonly id: string
  readonly principal: PrincipalId
  /** The public key as a JWK (EC P-256, RSA or Ed25519). */
  readonly publicKey: JsonWebKey
  readonly signCount: number
  readonly label?: string
  readonly createdAt: number
}

export interface WebAuthnStore {
  find(credentialId: string, signal?: Cancellable): Promise<WebAuthnCredential | null>
  list(principal: PrincipalId, signal?: Cancellable): Promise<readonly WebAuthnCredential[]>
  /** `DIRECTORY_CONFLICT` when the credential id is registered already. */
  add(credential: WebAuthnCredential, signal?: Cancellable): Promise<void>
  /** Stores the new counter; false when it is not above the stored one (a cloned authenticator), unless both are 0. */
  used(credentialId: string, signCount: number, at: number, signal?: Cancellable): Promise<boolean>
}

export interface TenantInfo {
  readonly id: TenantId
  readonly name: string
}

/** An address that forwards to other addresses, local or remote (no mailbox of its own). */
export interface AliasInfo {
  readonly address: string
  readonly targets: readonly string[]
  readonly tenant: TenantId | null
}

export interface PrincipalQuery {
  /** Only this tenant's; null = principals without a tenant. Absent = all. */
  readonly tenant?: TenantId | null
  readonly kind?: PrincipalKind
  /** Substring of the name, display name or an address. */
  readonly search?: string
  readonly limit?: number
  /** The `next` cursor of the previous page. */
  readonly after?: string
}

export interface PasswordCheck {
  readonly ok: boolean
  readonly credential?: 'password' | 'app-password'
  /** The matched app password: its id, and the protocols it may be used for (empty = all). */
  readonly credentialId?: string
  readonly scopes?: readonly string[]
}

export interface ScramSecrets {
  readonly salt: Uint8Array
  readonly iterations: number
  readonly storedKey: Uint8Array
  readonly serverKey: Uint8Array
}

export interface DirectoryAdmin {
  upsertPrincipal(p: Omit<Principal, 'id'> & { readonly id?: PrincipalId }, signal?: Cancellable): Promise<Principal>
  deletePrincipal(id: PrincipalId, signal?: Cancellable): Promise<void>
  setPassword(id: PrincipalId, password: string, signal?: Cancellable): Promise<void>
  createAppPassword(
    id: PrincipalId,
    label: string,
    scopes: readonly string[],
    signal?: Cancellable,
  ): Promise<{ readonly credential: StoredCredential; readonly secret: string }>
  revokeCredential(id: PrincipalId, credentialId: string, signal?: Cancellable): Promise<void>
  upsertDomain(d: DomainInfo, signal?: Cancellable): Promise<void>
  deleteDomain(name: DomainName, signal?: Cancellable): Promise<void>
  listPrincipals(
    query: PrincipalQuery,
    signal?: Cancellable,
  ): Promise<{ readonly items: readonly Principal[]; readonly next: string | null }>
  listDomains(query: { readonly tenant?: TenantId | null }, signal?: Cancellable): Promise<readonly DomainInfo[]>
  upsertTenant(t: TenantInfo, signal?: Cancellable): Promise<void>
  /** Refused (`DIRECTORY_IN_USE`) while a principal, domain or alias still belongs to it. */
  deleteTenant(id: TenantId, signal?: Cancellable): Promise<void>
  listTenants(signal?: Cancellable): Promise<readonly TenantInfo[]>
  upsertAlias(a: AliasInfo, signal?: Cancellable): Promise<void>
  deleteAlias(address: string, signal?: Cancellable): Promise<void>
  listAliases(
    query: { readonly tenant?: TenantId | null; readonly domain?: string },
    signal?: Cancellable,
  ): Promise<readonly AliasInfo[]>
  /** Enrols (or with null removes) the TOTP secret, base32. */
  setTotp(id: PrincipalId, secret: string | null, signal?: Cancellable): Promise<void>
}

export interface AuthEvent {
  readonly ip: string
  readonly username: string
  readonly protocol: string
  readonly at: number
}

/** Auth failures feed `ban/` (07 §4.3) per IP and per account. */
export interface AuthFailureSink {
  record(event: AuthEvent & { readonly reason: string }): void
}

/**
 * What `ban/` offers the SASL service: refuse or slow down before verifying, and clear an account's counter after a
 * success.
 */
export interface AuthThrottle extends AuthFailureSink {
  /** `locked`: refuse even the right password, answering exactly as for a wrong one (no account-existence oracle). */
  check(
    ip: string,
    username: string,
    signal?: Cancellable,
  ): Promise<{
    readonly blocked: boolean
    readonly retryAfterMs?: number
    readonly locked?: boolean
    readonly delayMs?: number
  }>
  success(event: AuthEvent): void
}

/**
 * Bearer tokens SASL OAUTHBEARER/XOAUTH2 and HTTP `Authorization: Bearer` accept: OIDC JWTs, web session tokens, a
 * backend's own. A verifier answers null for a token it does not recognise, so the next one can try.
 */
export interface TokenVerifier {
  readonly name: string
  verify(
    token: string,
    signal?: Cancellable,
  ): Promise<
    ({ readonly principal: PrincipalId } & TokenLiveness) | ({ readonly login: string } & TokenLiveness) | null
  >
}

export interface TokenLiveness {
  /** Whether the token still holds, for a long session it opened (`Authenticator.current`); absent: the generation. */
  readonly live?: (signal?: Cancellable) => Promise<boolean>
}
