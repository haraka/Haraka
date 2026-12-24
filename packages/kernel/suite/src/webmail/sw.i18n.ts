import { defineNamespace, registerCatalog } from 'haraka/i18n'

/** The text the service worker writes itself; both languages ship inside `sw.js`. */
export const swText = defineNamespace('webmail-sw', {
  'mail.title': 'New mail',
  'mail.body': 'You have new messages',
  'quiet.title': 'Mail',
  'quiet.body': 'No new messages',
  'sender.unknown': 'Unknown sender',
  'subject.none': '(no subject)',
  'notice.title': '{sender}: {subject}',
  'notice.account': '{account}: {title}',
  'verified.title': 'Notifications are on',
  'verified.body': 'New mail and calendar alerts will appear here.',
} as const)

registerCatalog('webmail-sw', 'fr-CA', () => import('./sw.fr-CA.ts'))
