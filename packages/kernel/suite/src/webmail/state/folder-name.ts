import type { Mailbox } from '../jmap/types.ts'
import { mailModel } from './mail-model.i18n.ts'

const DEFAULTS = {
  inbox: ['Inbox', () => mailModel.t('role.inbox')],
  drafts: ['Drafts', () => mailModel.t('role.drafts')],
  sent: ['Sent', () => mailModel.t('role.sent')],
  trash: ['Trash', () => mailModel.t('role.trash')],
  junk: ['Junk', () => mailModel.t('role.junk')],
  archive: ['Archive', () => mailModel.t('role.archive')],
} as const satisfies Record<string, readonly [string, () => string]>

/**
 * How a folder is named on screen. A folder with a standard role still called by the server's English default name
 * (store.ini `[defaults] mailboxes`) shows the role's name in the app language; a renamed folder shows its own name.
 * The stored name never changes.
 */
export function folderName(m: Pick<Mailbox, 'name' | 'role'>): string {
  const standard = m.role === null ? undefined : (DEFAULTS as Record<string, readonly [string, () => string]>)[m.role]
  return standard !== undefined && m.name === standard[0] ? standard[1]() : m.name
}
