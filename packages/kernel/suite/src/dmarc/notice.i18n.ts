import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const dmarcNotice = defineNamespace('dmarc-notice', {
  'from.name': 'Haraka on {server}',
  subject: '[{server}] DMARC alerts for {domain}',
  intro: 'The DMARC reports for {domain} need attention:',
  'failing-source': {
    one: '{ip}: {count} message in the last {days} days failed DMARC alignment, and this address never passed.',
    other: '{ip}: {count} messages in the last {days} days failed DMARC alignment, and this address never passed.',
  },
  'failing-share': '{share}% of the {messages} messages in the last {days} days failed DMARC alignment.',
  'policy-change': 'The DMARC policy of {domain} changed from {previous} to {current}.',
  enforcement: {
    one: '{count} message in the last {days} days was quarantined or rejected because of the DMARC policy.',
    other: '{count} messages in the last {days} days were quarantined or rejected because of the DMARC policy.',
  },
  'unreadable-report': {
    one: '{count} report in the last {days} days could not be read ({reason}).',
    other: '{count} reports in the last {days} days could not be read ({reason}).',
  },
  'reports-stopped': {
    one: 'No DMARC report arrived in the last {count} day, although reports arrived regularly before.',
    other: 'No DMARC report arrived in the last {count} days, although reports arrived regularly before.',
  },
  link: 'Details, and to acknowledge the alerts: {link}',
} as const)

registerCatalog('dmarc-notice', 'fr-CA', () => import('./notice.fr-CA.ts'))
