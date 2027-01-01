import { defineNamespace, registerCatalog } from 'haraka/i18n'

/** The sentences the mail model writes: toasts, errors, folder names by role and search errors. */
export const mailModel = defineNamespace('webmail-mail-model', {
  'toast.read': { one: 'Marked read {count} conversation', other: 'Marked read {count} conversations' },
  'toast.unread': { one: 'Marked unread {count} conversation', other: 'Marked unread {count} conversations' },
  'toast.flagged': { one: 'Flagged {count} conversation', other: 'Flagged {count} conversations' },
  'toast.unflagged': { one: 'Unflagged {count} conversation', other: 'Unflagged {count} conversations' },
  'toast.updated': { one: 'Updated {count} conversation', other: 'Updated {count} conversations' },
  'toast.labelAdded': {
    one: 'Added label {name} to {count} conversation',
    other: 'Added label {name} to {count} conversations',
  },
  'toast.labelRemoved': {
    one: 'Removed label {name} from {count} conversation',
    other: 'Removed label {name} from {count} conversations',
  },
  'toast.archived': { one: 'Archived {count} conversation', other: 'Archived {count} conversations' },
  'toast.deleted': { one: 'Deleted {count} conversation', other: 'Deleted {count} conversations' },
  'toast.destroyed': {
    one: 'Deleted {count} conversation for good',
    other: 'Deleted {count} conversations for good',
  },
  'toast.spam': { one: 'Marked {count} conversation as spam', other: 'Marked {count} conversations as spam' },
  'toast.moved': { one: 'Moved {count} conversation to {name}', other: 'Moved {count} conversations to {name}' },
  'toast.moved.unnamed': {
    one: 'Moved {count} conversation to folder',
    other: 'Moved {count} conversations to folder',
  },
  'toast.markedFolder': {
    one: 'Marked {count} message in {name} read',
    other: 'Marked {count} messages in {name} read',
  },
  'toast.markedFolder.unnamed': {
    one: 'Marked {count} message in the folder read',
    other: 'Marked {count} messages in the folder read',
  },
  'toast.noUnread': 'No unread messages in {name}',
  'toast.noUnread.unnamed': 'No unread messages in the folder',
  'toast.refused': '{done}; {failed}',
  'toast.notUpdated': '{count} not updated',
  'toast.undone': 'Undone',
  'toast.noArchive': 'There is no Archive folder',
  'toast.noJunk': 'There is no Junk folder',
  'toast.gone': 'That message no longer exists',
  'toast.scheduledCanceled': 'Scheduled send canceled; the message is in Drafts',

  'error.network': 'Cannot reach the server',
  'error.unauthenticated': 'Your session has ended. Sign in again.',
  'error.forbidden': 'You are not allowed to do that.',
  'error.overQuota': 'Not enough storage. Delete messages or empty the Trash.',
  'error.tooLarge': 'That is too large for this server.',
  'error.rateLimit': 'Too many requests. Try again in a moment.',
  'error.notFound': 'That no longer exists.',
  'error.serverUnavailable': 'The server is busy. Try again.',
  'error.accountReadOnly': 'This account is read-only.',
  'error.cannotUnsend': 'It has already been sent',
  'error.folderNotEmpty': 'The folder is not empty',
  'error.makeFolder': 'Cannot make the {name} folder: {reason}',
  'error.unmapped': '{detail}',

  'search.unmatched': 'unmatched )',
  'search.missingClose': 'missing )',
  'search.tooDeep': 'too deeply nested',
  'search.noFolder': 'no folder "{name}"',
  'search.noLabel': 'no label "{name}"',
  'search.unreadable': 'cannot read {term}',
} as const)

registerCatalog('webmail-mail-model', 'fr-CA', () => import('./mail-model.fr-CA.ts'))
