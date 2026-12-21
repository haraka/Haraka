import { fromJmapRights, PRESETS, type Rights, type ShareKind, toJmapRights } from 'haraka/core/rights'
import type { Id } from './jmap/types.ts'

export type { ShareKind }

/** A JMAP rights object (`myRights`, a `shareWith` value). */
export type JmapRightsObject = Readonly<Record<string, boolean>>

export interface ShareLevel {
  readonly id: string
  readonly label: string
  readonly rights: Rights
}

const level = (id: string, label: string, rights: Rights): ShareLevel => ({ id, label, rights })

/**
 * What the Share dialog and the delegation settings offer, in plain words, weakest first (RFC 4314 presets). The
 * calendar's "respond to invitations" is read plus `1` (mayRSVP, jmap-calendars §4).
 */
export const SHARE_LEVELS: Readonly<Record<ShareKind, readonly ShareLevel[]>> = {
  mailbox: [
    level('read', 'Can view', PRESETS.mailbox.read),
    level('write', 'Can edit', PRESETS.mailbox.write),
    level('manage', 'Can edit and share', PRESETS.mailbox.manage),
  ],
  calendar: [
    level('freeBusy', 'Can view free/busy only', PRESETS.calendar.freeBusy),
    level('read', 'Can view', PRESETS.calendar.read),
    level('respond', 'Can view and respond to invitations', `${PRESETS.calendar.read}1`),
    level('write', 'Can edit', PRESETS.calendar.write),
    level('manage', 'Can edit and share', PRESETS.calendar.manage),
  ],
  addressbook: [
    level('read', 'Can view', PRESETS.addressbook.read),
    level('write', 'Can edit', PRESETS.addressbook.write),
    level('manage', 'Can edit and share', PRESETS.addressbook.manage),
  ],
  files: [
    level('read', 'Can view', PRESETS.files.read),
    level('write', 'Can edit', PRESETS.files.write),
    level('manage', 'Can edit and share', PRESETS.files.manage),
  ],
}

/** The JMAP rights object of a level, as `shareWith` takes it. */
export const jmapRightsOf = (kind: ShareKind, rights: Rights): JmapRightsObject => toJmapRights(kind, rights)

/** The level a JMAP rights object amounts to; `custom` when it is none of them (set over IMAP or DAV). */
export function levelOfJmap(kind: ShareKind, value: JmapRightsObject): ShareLevel {
  const letters = fromJmapRights(kind, value)
  // compared as JMAP sees them: a calendar's `k` exists only in account templates
  return (
    SHARE_LEVELS[kind].find((l) => fromJmapRights(kind, toJmapRights(kind, l.rights)) === letters) ??
    level('custom', 'Custom access', letters)
  )
}

/** The level of RFC 4314 letters (Delegation templates); `none` for '' and `custom` for anything else. */
export function levelOfLetters(kind: ShareKind, letters: Rights | undefined): ShareLevel {
  if (!letters) return level('none', 'No access', '')
  return SHARE_LEVELS[kind].find((l) => l.rights === letters) ?? level('custom', 'Custom access', letters)
}

export type SendRight = 'as' | 'on-behalf'

export const SEND_LABELS: Readonly<Record<SendRight | 'none', string>> = {
  none: 'Cannot send for me',
  as: 'Can send as me',
  'on-behalf': 'Can send on my behalf',
}

/** RFC 9670 §2 Principal, as the webmail reads it. */
export interface Principal {
  readonly id: Id
  readonly type: 'individual' | 'group' | 'resource' | 'location' | 'other'
  readonly name: string
  readonly email: string | null
  readonly accounts?: Readonly<Record<Id, { readonly name: string; readonly isPersonal: boolean }>> | null
}

/** RFC 9670 §3. */
export interface ShareNotification {
  readonly id: Id
  readonly created: string
  readonly changedBy: { readonly name: string; readonly email: string | null }
  readonly objectType: 'Mailbox' | 'Calendar' | 'AddressBook' | 'FileNode'
  readonly objectAccountId: Id
  readonly objectId: Id
  readonly oldRights: JmapRightsObject | null
  readonly newRights: JmapRightsObject | null
  readonly name: string
}

export const OBJECT_KIND: Readonly<Record<ShareNotification['objectType'], ShareKind>> = {
  Mailbox: 'mailbox',
  Calendar: 'calendar',
  AddressBook: 'addressbook',
  FileNode: 'files',
}

const NOUN: Readonly<Record<ShareKind, string>> = {
  mailbox: 'folder',
  calendar: 'calendar',
  addressbook: 'address book',
  files: 'folder',
}

/** "Alice shared the folder Projects with you (Can view)", "…stopped sharing…", "…changed your access to…". */
export function notificationText(n: ShareNotification): string {
  const kind = OBJECT_KIND[n.objectType]
  const who = n.changedBy.name || n.changedBy.email || 'Someone'
  const what = `the ${NOUN[kind]} ${n.name}`
  const visible = (r: JmapRightsObject | null) => r !== null && fromJmapRights(kind, r) !== ''
  if (!visible(n.newRights)) return `${who} stopped sharing ${what} with you`
  const access = levelOfJmap(kind, n.newRights ?? {}).label
  if (!visible(n.oldRights)) return `${who} shared ${what} with you (${access})`
  return `${who} changed your access to ${what} (${access})`
}

/** One row of a Share dialog: who, and the level they hold. */
export interface ShareEntry {
  readonly principalId: Id
  readonly label: string
  readonly level: ShareLevel
}

/** The rows of a `shareWith` map, named from the principals the dialog knows, sorted by name. */
export function shareEntries(
  kind: ShareKind,
  shareWith: Readonly<Record<Id, JmapRightsObject>> | null | undefined,
  principals: ReadonlyMap<Id, Principal>,
): ShareEntry[] {
  return Object.entries(shareWith ?? {})
    .map(([id, rights]) => ({
      principalId: id,
      label: principalLabel(principals.get(id), id),
      level: levelOfJmap(kind, rights),
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
}

export function principalLabel(p: Principal | undefined, id: Id): string {
  if (p === undefined) return id === 'anyone' ? 'Everyone' : id
  if (p.email && p.name && p.name !== p.email) return `${p.name} <${p.email}>`
  return p.name || p.email || id
}
