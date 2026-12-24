import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const imipTexts = defineNamespace('imip-mail', {
  'subject.request': 'Invitation: {summary}',
  'subject.cancel': 'Cancelled: {summary}',
  'subject.reply': 'Reply: {summary}',
  'subject.refresh': 'Refresh: {summary}',
  'subject.counter': 'Counter proposal: {summary}',
  'subject.declinecounter': 'Counter proposal declined: {summary}',
  'subject.other': '{method}: {summary}',
  'summary.untitled': '(no title)',
} as const)

registerCatalog('imip-mail', 'fr-CA', () => import('./imip.fr-CA.ts'))
