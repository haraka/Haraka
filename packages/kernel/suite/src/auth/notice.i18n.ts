import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const passwordNotice = defineNamespace('password-notice', {
  'from.name': 'Haraka on {server}',
  subject: '[{server}] Your password was changed',
  changed: 'The password of {account} on {server} was changed on {date} UTC.',
  'signed-out': 'Web sessions and mail apps signed in with the old password were signed out. Passkeys still sign in.',
  'app-passwords.revoked': 'App passwords were revoked.',
  'app-passwords.kept': 'App passwords were kept.',
  unexpected: 'If you did not expect this, tell your administrator at once.',
} as const)

registerCatalog('password-notice', 'fr-CA', () => import('./notice.fr-CA.ts'))
