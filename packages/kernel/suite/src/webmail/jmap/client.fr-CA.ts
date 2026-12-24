import type { Translation } from 'haraka/i18n'
import type { jmapText } from './client.i18n.ts'

const fr: Translation<typeof jmapText.en> = {
  'error.noAccount': 'la session n’a aucun compte de courriel principal',
  'error.expired': 'la session a expiré',
  'error.noResponse': 'aucune réponse',
}
export default fr
