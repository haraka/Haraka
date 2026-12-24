import type { Translation } from '#i18n'
import type { unsubscribePage } from './unsubscribe.i18n.ts'

const fr: Translation<typeof unsubscribePage.en> = {
  'invalid.title': 'Lien non valide',
  'invalid.body': 'Ce lien de désabonnement n’est pas valide.',
  'done.title': 'Désabonnement effectué',
  'done.body': 'Plus aucun courriel ne sera envoyé à {address}.',
  'ask.title': 'Se désabonner',
  'ask.body': 'Ne plus envoyer de courriels à {address}?',
  'ask.button': 'Se désabonner',
}
export default fr
