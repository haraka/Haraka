import { fromJmapRights, PRESETS, type Rights, type ShareKind, toJmapRights } from 'haraka/core/rights'
import { collator, currentLocale } from 'haraka/i18n'
import type { Id } from './jmap/types.ts'
import { sharingText } from './sharing.i18n.ts'

export type { ShareKind }

/** A JMAP rights object (`myRights`, a `shareWith` value). */
export type JmapRightsObject = Readonly<Record<string, boolean>>

export interface ShareLevel {
  readonly id: string
  readonly label: string
  readonly rights: Rights
}

type LevelKey =
  | 'level.read'
  | 'level.write'
  | 'level.manage'
  | 'level.freeBusy'
  | 'level.respond'
  | 'level.custom'
  | 'level.none'

// the label is read where it is shown, so a list built once follows a change of language
const level = (id: string, label: LevelKey, rights: Rights): ShareLevel => ({
  id,
  get label() {
    return sharingText.t(label)
  },
  rights,
})

/**
 * What the Share dialog and the delegation settings offer, in plain words, weakest first (RFC 4314 presets). The
 * calendar's "respond to invitations" is read plus `1` (mayRSVP, jmap-calendars §4).
 */
export const SHARE_LEVELS: Readonly<Record<ShareKind, readonly ShareLevel[]>> = {
  mailbox: [
    level('read', 'level.read', PRESETS.mailbox.read),
    level('write', 'level.write', PRESETS.mailbox.write),
    level('manage', 'level.manage', PRESETS.mailbox.manage),
  ],
  calendar: [
    level('freeBusy', 'level.freeBusy', PRESETS.calendar.freeBusy),
    level('read', 'level.read', PRESETS.calendar.read),
    level('respond', 'level.respond', `${PRESETS.calendar.read}1`),
    level('write', 'level.write', PRESETS.calendar.write),
    level('manage', 'level.manage', PRESETS.calendar.manage),
  ],
  addressbook: [
    level('read', 'level.read', PRESETS.addressbook.read),
    level('write', 'level.write', PRESETS.addressbook.write),
    level('manage', 'level.manage', PRESETS.addressbook.manage),
  ],
  files: [
    level('read', 'level.read', PRESETS.files.read),
    level('write', 'level.write', PRESETS.files.write),
    level('manage', 'level.manage', PRESETS.files.manage),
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
    level('custom', 'level.custom', letters)
  )
}

/** The level of RFC 4314 letters (Delegation templates); `none` for '' and `custom` for anything else. */
export function levelOfLetters(kind: ShareKind, letters: Rights | undefined): ShareLevel {
  if (!letters) return level('none', 'level.none', '')
  return SHARE_LEVELS[kind].find((l) => l.rights === letters) ?? level('custom', 'level.custom', letters)
}

export type SendRight = 'as' | 'on-behalf'

export const SEND_LABELS: Readonly<Record<SendRight | 'none', string>> = {
  get none() {
    return sharingText.t('send.none')
  },
  get as() {
    return sharingText.t('send.as')
  },
  get 'on-behalf'() {
    return sharingText.t('send.onBehalf')
  },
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

type Noun = 'folder' | 'calendar' | 'addressbook'

const NOUN: Readonly<Record<ShareKind, Noun>> = {
  mailbox: 'folder',
  calendar: 'calendar',
  addressbook: 'addressbook',
  files: 'folder',
}

const SHARED = {
  folder: 'notice.shared.folder',
  calendar: 'notice.shared.calendar',
  addressbook: 'notice.shared.addressbook',
} as const

const STOPPED = {
  folder: 'notice.stopped.folder',
  calendar: 'notice.stopped.calendar',
  addressbook: 'notice.stopped.addressbook',
} as const

const CHANGED = {
  folder: 'notice.changed.folder',
  calendar: 'notice.changed.calendar',
  addressbook: 'notice.changed.addressbook',
} as const

/** "Alice shared the folder Projects with you (Can view)", "…stopped sharing…", "…changed your access to…". */
export function notificationText(n: ShareNotification): string {
  const kind = OBJECT_KIND[n.objectType]
  const noun = NOUN[kind]
  const who = n.changedBy.name || n.changedBy.email || sharingText.t('notice.someone')
  const visible = (r: JmapRightsObject | null) => r !== null && fromJmapRights(kind, r) !== ''
  if (!visible(n.newRights)) return sharingText.t(STOPPED[noun], { who, name: n.name })
  const access = levelOfJmap(kind, n.newRights ?? {}).label
  if (!visible(n.oldRights)) return sharingText.t(SHARED[noun], { who, name: n.name, access })
  return sharingText.t(CHANGED[noun], { who, name: n.name, access })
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
    .sort((a, b) => collator(currentLocale()).compare(a.label, b.label))
}

export function principalLabel(p: Principal | undefined, id: Id): string {
  if (p === undefined) return id === 'anyone' ? sharingText.t('principal.everyone') : id
  if (p.email && p.name && p.name !== p.email) return `${p.name} <${p.email}>`
  return p.name || p.email || id
}
