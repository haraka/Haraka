import type { Translation } from 'haraka/i18n'
import type { imipTexts } from './imip.i18n.ts'

const fr: Translation<typeof imipTexts.en> = {
  'subject.request': 'Invitation\u00a0: {summary}',
  'subject.cancel': 'Annulé\u00a0: {summary}',
  'subject.reply': 'Réponse\u00a0: {summary}',
  'subject.refresh': 'Demande d’actualisation\u00a0: {summary}',
  'subject.counter': 'Contre-proposition\u00a0: {summary}',
  'subject.declinecounter': 'Contre-proposition refusée\u00a0: {summary}',
  'subject.other': '{method}\u00a0: {summary}',
  'summary.untitled': '(sans titre)',
}
export default fr
