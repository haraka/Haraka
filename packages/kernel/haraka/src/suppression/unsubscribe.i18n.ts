import { defineNamespace, registerCatalog } from '#i18n'

export const unsubscribePage = defineNamespace('unsubscribe-page', {
  'invalid.title': 'Link not valid',
  'invalid.body': 'This unsubscribe link is not valid.',
  'done.title': 'Unsubscribed',
  'done.body': 'No more mail will be sent to {address}.',
  'ask.title': 'Unsubscribe',
  'ask.body': 'Stop sending mail to {address}?',
  'ask.button': 'Unsubscribe',
} as const)

registerCatalog('unsubscribe-page', 'fr-CA', () => import('./unsubscribe.fr-CA.ts'))
