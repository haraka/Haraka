import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const alertText = defineNamespace('push-alert', {
  'title.none': '(No title)',
  'allday.today': 'All day today',
  'allday.tomorrow': 'All day tomorrow',
  'allday.in': { one: 'All day in {count} day', other: 'All day in {count} days' },
  'when.now': 'Starts now',
  'when.ahead': 'Starts in {span}',
  'when.behind': 'Started {span} ago',
  'span.pair': '{major} {minor}',
  body: '{when} ({time})',
} as const)

registerCatalog('push-alert', 'fr-CA', () => import('./alert-notice.fr-CA.ts'))
