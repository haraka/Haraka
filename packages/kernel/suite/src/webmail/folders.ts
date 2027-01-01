import { currentLocale } from 'haraka/i18n'
import type { Id, Mailbox } from './jmap/types.ts'
import { folders } from './folders.i18n.ts'

const ROLE_KEYS = {
  inbox: 'role.inbox',
  drafts: 'role.drafts',
  sent: 'role.sent',
  trash: 'role.trash',
  junk: 'role.junk',
  archive: 'role.archive',
  snoozed: 'role.snoozed',
} as const

/** The names the store gives its default folders (`store.ini [defaults] mailboxes`). */
const DEFAULT_NAMES: Readonly<Record<keyof typeof ROLE_KEYS, readonly string[]>> = {
  inbox: ['inbox'],
  drafts: ['drafts'],
  sent: ['sent'],
  trash: ['trash'],
  junk: ['junk'],
  archive: ['archive'],
  snoozed: ['snoozed'],
}

/**
 * What to show for a folder. A default folder under its English name reads in the language on screen; a folder the
 * person renamed or created keeps its name, and English shows every name as stored.
 */
export function folderLabel(m: Pick<Mailbox, 'name' | 'role'>): string {
  if (currentLocale() === 'en') return m.name
  const role = m.role as keyof typeof ROLE_KEYS | null
  if (role === null || !Object.hasOwn(ROLE_KEYS, role)) return m.name
  return DEFAULT_NAMES[role].includes(m.name.toLowerCase()) ? folders.t(ROLE_KEYS[role]) : m.name
}

/** `Parent/Child` with each folder's {@link folderLabel}. */
export function folderPath(m: Mailbox, all: readonly Mailbox[]): string {
  const byId = new Map<Id, Mailbox>(all.map((x) => [x.id, x]))
  const names: string[] = []
  for (let at: Mailbox | undefined = m; at !== undefined; at = at.parentId === null ? undefined : byId.get(at.parentId))
    names.unshift(folderLabel(at))
  return names.join('/')
}

/** `text` in lower case without accents, so `boite` finds `Boîte de réception`. */
export const foldForSearch = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
