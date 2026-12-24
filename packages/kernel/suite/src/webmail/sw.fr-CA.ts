import type { Translation } from 'haraka/i18n'
import type { swText } from './sw.i18n.ts'

const fr: Translation<typeof swText.en> = {
  'mail.title': 'Nouveau courriel',
  'mail.body': 'Vous avez de nouveaux messages',
  'quiet.title': 'Courriel',
  'quiet.body': 'Aucun nouveau message',
  'sender.unknown': 'Provenance inconnue',
  'subject.none': '(sans objet)',
  'notice.title': '{sender}\u00a0: {subject}',
  'notice.account': '{account}\u00a0: {title}',
  'verified.title': 'Les notifications sont activées',
  'verified.body': 'Les nouveaux courriels et les rappels du calendrier s’afficheront ici.',
}
export default fr
