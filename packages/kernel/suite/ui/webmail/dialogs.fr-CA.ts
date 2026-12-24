import type { Translation } from 'haraka/i18n'
import type { dialogs } from './dialogs.i18n.ts'

const fr: Translation<typeof dialogs.en> = {
  'shortcuts.title': 'Raccourcis clavier',
  'move.title': 'Déplacer vers un dossier',
  'move.folder': 'Dossier',
  'move.placeholder': 'Nom du dossier',
  'toast.undo': 'Annuler',
  'toast.dismiss': 'Fermer',
  'ask.cancel': 'Annuler',
}
export default fr
