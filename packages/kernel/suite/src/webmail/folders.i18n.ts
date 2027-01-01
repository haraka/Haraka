import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const folders = defineNamespace('webmail-folders', {
  'role.inbox': 'Inbox',
  'role.drafts': 'Drafts',
  'role.sent': 'Sent',
  'role.trash': 'Trash',
  'role.junk': 'Junk',
  'role.archive': 'Archive',
  'role.snoozed': 'Snoozed',
} as const)

registerCatalog('webmail-folders', 'fr-CA', () => import('./folders.fr-CA.ts'))
