import type { Grantee, JmapRights, PrincipalId } from 'haraka/core'

/**
 * JMAP Sharing (RFC 9670) and Mailbox sharing (draft-ietf-jmap-mail-sharing-03): capabilities, methods and objects
 * (docs/reference/sharing.md §5.2). Rights objects come from `haraka/core`'s `JMAP_RIGHTS`.
 */
export const JMAP_SHARING_CAPABILITIES = {
  principals: 'urn:ietf:params:jmap:principals',
  /** An account-capability key only (RFC 9670 §1.5.2). */
  owner: 'urn:ietf:params:jmap:principals:owner',
  mailShare: 'urn:ietf:params:jmap:mail:share',
} as const

export const JMAP_SHARING_METHODS = {
  'Principal/get': JMAP_SHARING_CAPABILITIES.principals,
  'Principal/changes': JMAP_SHARING_CAPABILITIES.principals,
  'Principal/set': JMAP_SHARING_CAPABILITIES.principals,
  'Principal/query': JMAP_SHARING_CAPABILITIES.principals,
  'Principal/queryChanges': JMAP_SHARING_CAPABILITIES.principals,
  'ShareNotification/get': JMAP_SHARING_CAPABILITIES.principals,
  'ShareNotification/changes': JMAP_SHARING_CAPABILITIES.principals,
  'ShareNotification/set': JMAP_SHARING_CAPABILITIES.principals,
  'ShareNotification/query': JMAP_SHARING_CAPABILITIES.principals,
  'ShareNotification/queryChanges': JMAP_SHARING_CAPABILITIES.principals,
} as const

/** RFC 9670 §1.5.1, in the actor's own account. */
export interface PrincipalsAccountCapability {
  readonly currentUserPrincipalId: string | null
}

/** RFC 9670 §1.5.2, in every account owned by a principal. */
export interface PrincipalsOwnerCapability {
  readonly accountIdForPrincipal: string
  readonly principalId: string
}

/** RFC 8620 §2 Account, as Principal.accounts and the session carry it. */
export interface SessionAccount {
  readonly name: string
  readonly isPersonal: boolean
  readonly isReadOnly: boolean
  readonly accountCapabilities: { readonly [capability: string]: unknown }
}

/** RFC 9670 §2. */
export interface PrincipalObject {
  readonly id: string
  readonly type: 'individual' | 'group' | 'resource' | 'location' | 'other'
  readonly name: string
  readonly description: string | null
  readonly email: string | null
  readonly timeZone: string | null
  readonly capabilities: { readonly [capability: string]: unknown }
  readonly accounts: { readonly [accountId: string]: SessionAccount } | null
}

/** draft-ietf-jmap-mail-sharing-03 §2.1: under `urn:ietf:params:jmap:mail:share` in `capabilities`. */
export interface MailSharePrincipalCapability {
  readonly mayShareWith: boolean
}

/** RFC 9670 §2.4.1. */
export interface PrincipalFilterCondition {
  readonly accountIds?: readonly string[]
  readonly email?: string
  readonly name?: string
  readonly text?: string
  readonly type?: PrincipalObject['type']
  readonly timeZone?: string
}

/** RFC 9670 §3. */
export interface ShareNotificationObject {
  readonly id: string
  readonly created: string
  readonly changedBy: { readonly name: string; readonly email: string | null; readonly principalId: string | null }
  readonly objectType: 'Mailbox' | 'Calendar' | 'AddressBook' | 'FileNode'
  readonly objectAccountId: string
  readonly objectId: string
  readonly oldRights: { readonly [right: string]: boolean } | null
  readonly newRights: { readonly [right: string]: boolean } | null
  readonly name: string
}

/** RFC 9670 §3.4.1. */
export interface ShareNotificationFilterCondition {
  readonly after?: string | null
  readonly before?: string | null
  readonly objectType?: ShareNotificationObject['objectType']
  readonly objectAccountId?: string
}

/** RFC 8621 §2 MailboxRights plus mayShare (draft-ietf-jmap-mail-sharing-03 §2). */
export type MailboxRights = JmapRights<'mailbox'>
/** RFC 9610 §2. */
export type AddressBookRights = JmapRights<'addressbook'>

/** The tenant's "everyone" pseudo-principal: `anyone` in an ACL, a `group` Principal in JMAP. */
export const ANYONE_PRINCIPAL_ID = 'anyone'

/**
 * JMAP Ids are 1-255 of `[A-Za-z0-9_-]` (RFC 8620 §1.2); directory ids such as `ldap:cn=…` are not, so every principal
 * id travels as `P` + base64url of its UTF-8 (DNs up to 190 bytes fit).
 */
export function jmapPrincipalId(grantee: Grantee): string {
  return grantee === 'anyone' ? ANYONE_PRINCIPAL_ID : `P${Buffer.from(grantee, 'utf8').toString('base64url')}`
}

/** The grantee a JMAP principal id names; null when it is not one of ours. */
export function granteeOfJmapId(id: string): Grantee | null {
  if (id === ANYONE_PRINCIPAL_ID) return 'anyone'
  if (!/^P[A-Za-z0-9_-]+$/.test(id)) return null
  const text = Buffer.from(id.slice(1), 'base64url').toString('utf8')
  return jmapPrincipalId(text as PrincipalId) === id ? (text as PrincipalId) : null
}

/** RFC 9670 §2 `type` for a directory principal kind; shared accounts are `other` (they are not share targets). */
export function principalType(kind: string): PrincipalObject['type'] {
  if (kind === 'individual') return 'individual'
  if (kind === 'group' || kind === 'list') return 'group'
  if (kind === 'resource') return 'resource'
  return 'other'
}
