import { normalizeRights, PRESETS, type Rights, type TemplateKind } from 'haraka/core/rights'
import { ApiError, type ApiClient, seg } from './api.ts'
import type { Principal } from './directory.ts'
import { describeError } from './format.ts'

export type { TemplateKind }
export type SendRight = 'as' | 'on-behalf'
export type SeenMode = 'per-user' | 'shared'

/** `haraka-suite/auth` sharing-admin routes (docs/reference/sharing.md §2 account shares), as JSON. */
export interface AccountShare {
  /** A principal id or `anyone`. */
  readonly grantee: string
  readonly rights: { readonly [K in TemplateKind]?: Rights }
  readonly send: SendRight | null
  /** The login, `$group` or `anyone`; null for a deleted principal. */
  readonly name?: string | null
}

export interface AccountSharing {
  readonly items: readonly AccountShare[]
  readonly settings: { readonly seen: SeenMode }
}

/** `/api/v1/accounts/:account/shares` and `/sharing-settings`: owners, their tenant's admins and operators. */
export class SharingApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  shares = (account: string): Promise<AccountSharing> => this.#api.get(`/accounts/${seg(account)}/shares`)
  setShare = (account: string, grantee: string, share: Pick<AccountShare, 'rights' | 'send'>): Promise<AccountShare> =>
    this.#api.put(`/accounts/${seg(account)}/shares/${seg(grantee)}`, share)
  removeShare = (account: string, grantee: string): Promise<void> =>
    this.#api.delete(`/accounts/${seg(account)}/shares/${seg(grantee)}`)
  setSeen = (account: string, seen: SeenMode): Promise<{ seen: SeenMode }> =>
    this.#api.put(`/accounts/${seg(account)}/sharing-settings`, { seen })
}

export const KINDS: readonly TemplateKind[] = ['mailbox', 'calendar', 'addressbook']

export const KIND_LABELS: Readonly<Record<TemplateKind, string>> = {
  mailbox: 'Mail',
  calendar: 'Calendars',
  addressbook: 'Contacts',
}

export interface Level {
  /** `none`, a `PRESETS` name, or `custom` (letters set over IMAP SETACL or DAV). */
  readonly id: string
  readonly label: string
  readonly rights: Rights
}

const level = (id: string, label: string, rights: Rights): Level => ({ id, label, rights })

/** The choices an admin picks from, in plain words, weakest first. */
export const LEVELS: Readonly<Record<TemplateKind, readonly Level[]>> = {
  mailbox: [
    level('none', 'No access', ''),
    level('read', 'Can read', PRESETS.mailbox.read),
    level('write', 'Can read, file and delete', PRESETS.mailbox.write),
    level('manage', 'Full control, including sharing', PRESETS.mailbox.manage),
  ],
  calendar: [
    level('none', 'No access', ''),
    level('freeBusy', 'Can see free/busy only', PRESETS.calendar.freeBusy),
    level('read', 'Can view', PRESETS.calendar.read),
    level('write', 'Can edit and respond to invitations', PRESETS.calendar.write),
    level('manage', 'Full control, including sharing', PRESETS.calendar.manage),
  ],
  addressbook: [
    level('none', 'No access', ''),
    level('read', 'Can view', PRESETS.addressbook.read),
    level('write', 'Can edit', PRESETS.addressbook.write),
    level('manage', 'Full control, including sharing', PRESETS.addressbook.manage),
  ],
}

/** The level whose rights equal `rights`, or a `custom` level carrying them. */
export function levelOf(kind: TemplateKind, rights: Rights | undefined): Level {
  const r = normalizeRights(kind, rights ?? '')
  return LEVELS[kind].find((l) => l.rights === r) ?? level('custom', `Custom (${r})`, r)
}

export const SEND_LABELS: Readonly<Record<SendRight | 'none', string>> = {
  none: 'Cannot send',
  as: 'Send as this account',
  'on-behalf': 'Send on behalf of this account',
}

export const SEEN_LABELS: Readonly<Record<SeenMode, string>> = {
  'per-user': 'Each person keeps their own read/unread state',
  shared: 'Everyone shares one read/unread state',
}

/**
 * A refused grant in plain words. The server gives one answer for unknown, other-tenant and non-target names, so
 * the message lists what may be named.
 */
export function shareProblem(err: unknown, who: string): string {
  if (err instanceof ApiError && err.status === 404)
    return `${who} cannot be given access: only people and groups of this account's tenant can.`
  return describeError(err)
}

/** The rights to send for the chosen levels; kinds at `none` are left out (that removes their entries). */
export function shareRights(levels: Readonly<Partial<Record<TemplateKind, Rights>>>): AccountShare['rights'] {
  const out: Partial<Record<TemplateKind, Rights>> = {}
  for (const k of KINDS) {
    const r = normalizeRights(k, levels[k] ?? '')
    if (r !== '') out[k] = r
  }
  return out
}

/** How a grantee reads in a table: groups as `Group <name>`, `anyone` as everyone in the tenant. */
export function granteeLabel(share: Pick<AccountShare, 'grantee' | 'name'>): string {
  if (share.grantee === 'anyone') return 'Everyone in the tenant'
  if (!share.name) return `Deleted principal (${share.grantee})`
  return share.name.startsWith('$') ? `Group ${share.name.slice(1)}` : share.name
}

/** Principals from a read-only directory (LDAP ids are `ldap:<uuid or dn>`): change them in the directory itself. */
export const readOnlyPrincipal = (p: Pick<Principal, 'id'>): boolean => p.id.startsWith('ldap:')
