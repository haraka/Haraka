import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const appsText = defineNamespace('webmail-apps', {
  'scope.mailRead': 'Read mail',
  'scope.mailWrite': 'Organise mail (move, flag, delete)',
  'scope.mailSend': 'Send mail',
  'scope.calendarRead': 'Read calendars',
  'scope.calendarWrite': 'Change calendars',
  'scope.contactsRead': 'Read contacts',
  'scope.contactsWrite': 'Change contacts',
  'scope.filtersWrite': 'Change filters',
  'scope.filesRead': 'Read files',
  'scope.filesWrite': 'Change files',
  'scope.admin': 'Administer the server',
  'grant.unknown': 'unknown',
  'grant.limit': {
    one: 'Limited to the last {count} day of mail.',
    other: 'Limited to the last {count} days of mail.',
  },
  'grant.dates': 'Connected {connected} · last used {used}',
  'error.status': 'The server answered {status}',
  title: 'Connected apps',
  intro: 'Apps you have allowed to use your account, such as AI assistants. Disconnect any you no longer use.',
  loading: 'Loading…',
  unavailable: 'This server does not offer connected apps.',
  none: 'No apps are connected.',
  disconnect: 'Disconnect',
  access: 'Access',
  'confirm.title': 'Disconnect {client}?',
  'confirm.message': 'It will lose access to your account at once.',
  disconnected: '{client} disconnected',
} as const)

registerCatalog('webmail-apps', 'fr-CA', () => import('./grants.fr-CA.ts'))
