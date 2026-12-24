import { normalizeRights, PRESETS, type Rights, type TemplateKind } from 'haraka/core/rights'
import type { PlaceholdersOf } from 'haraka/i18n'
import { ApiError, type ApiClient, seg } from './api.ts'
import type { Principal } from './directory.ts'
import { describeError } from './format.ts'
import { adminSharing } from './sharing.i18n.ts'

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

const KIND_KEYS = {
  mailbox: 'kind.mailbox',
  calendar: 'kind.calendar',
  addressbook: 'kind.addressbook',
} as const satisfies Record<TemplateKind, string>

export const kindLabel = (kind: TemplateKind): string => adminSharing.t(KIND_KEYS[kind])

type StaticKey = {
  [K in keyof typeof adminSharing.en]: [PlaceholdersOf<(typeof adminSharing.en)[K]>] extends [never] ? K : never
}[keyof typeof adminSharing.en]

export interface Level {
  /** `none`, a `PRESETS` name, or `custom` (letters set over IMAP SETACL or DAV). */
  readonly id: string
  /** In the language on screen when it is read. */
  readonly label: string
  readonly rights: Rights
}

const level = (id: string, key: StaticKey, rights: Rights): Level => ({
  id,
  rights,
  get label() {
    return adminSharing.t(key)
  },
})

/** The choices an admin picks from, in plain words, weakest first. */
export const LEVELS: Readonly<Record<TemplateKind, readonly Level[]>> = {
  mailbox: [
    level('none', 'level.none', ''),
    level('read', 'level.mailbox.read', PRESETS.mailbox.read),
    level('write', 'level.mailbox.write', PRESETS.mailbox.write),
    level('manage', 'level.manage', PRESETS.mailbox.manage),
  ],
  calendar: [
    level('none', 'level.none', ''),
    level('freeBusy', 'level.calendar.freeBusy', PRESETS.calendar.freeBusy),
    level('read', 'level.view', PRESETS.calendar.read),
    level('write', 'level.calendar.write', PRESETS.calendar.write),
    level('manage', 'level.manage', PRESETS.calendar.manage),
  ],
  addressbook: [
    level('none', 'level.none', ''),
    level('read', 'level.view', PRESETS.addressbook.read),
    level('write', 'level.edit', PRESETS.addressbook.write),
    level('manage', 'level.manage', PRESETS.addressbook.manage),
  ],
}

/** The level whose rights equal `rights`, or a `custom` level carrying them. */
export function levelOf(kind: TemplateKind, rights: Rights | undefined): Level {
  const r = normalizeRights(kind, rights ?? '')
  return (
    LEVELS[kind].find((l) => l.rights === r) ?? {
      id: 'custom',
      rights: r,
      get label() {
        return adminSharing.t('level.custom', { rights: r })
      },
    }
  )
}

const SEND_KEYS = {
  none: 'send.none',
  as: 'send.as',
  'on-behalf': 'send.onBehalf',
} as const satisfies Record<SendRight | 'none', StaticKey>

export const sendLabel = (send: SendRight | 'none'): string => adminSharing.t(SEND_KEYS[send])

const SEEN_KEYS = { 'per-user': 'seen.perUser', shared: 'seen.shared' } as const satisfies Record<SeenMode, StaticKey>

export const seenLabel = (mode: SeenMode): string => adminSharing.t(SEEN_KEYS[mode])

/**
 * A refused grant in plain words. The server gives one answer for unknown, other-tenant and non-target names, so
 * the message lists what may be named.
 */
export function shareProblem(err: unknown, who: string): string {
  if (err instanceof ApiError && err.status === 404) return adminSharing.t('problem.notTarget', { who })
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
  if (share.grantee === 'anyone') return adminSharing.t('grantee.everyone')
  if (!share.name) return adminSharing.t('grantee.deleted', { id: share.grantee })
  return share.name.startsWith('$') ? adminSharing.t('grantee.group', { name: share.name.slice(1) }) : share.name
}

/** Principals from a read-only directory (LDAP ids are `ldap:<uuid or dn>`): change them in the directory itself. */
export const readOnlyPrincipal = (p: Pick<Principal, 'id'>): boolean => p.id.startsWith('ldap:')
