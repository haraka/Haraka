import type { Translation } from 'haraka/i18n'
import type { boot } from './boot.i18n.ts'

const fr: Translation<typeof boot.en> = {
  loading: 'Chargement…',
  failed: 'La messagerie Web n’a pas pu démarrer\u00a0: {message}',
}
export default fr
