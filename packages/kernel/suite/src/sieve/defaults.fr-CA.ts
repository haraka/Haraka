import type { Translation } from 'haraka/i18n'
import type { sieveDefaults } from './defaults.i18n.ts'

const fr: Translation<typeof sieveDefaults.en> = {
  'vacation.subject': 'Réponse automatique',
  'notify.subject': 'Nouveau message',
}
export default fr
