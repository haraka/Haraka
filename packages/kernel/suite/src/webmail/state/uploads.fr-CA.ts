import type { Translation } from 'haraka/i18n'
import type { uploadText } from './uploads.i18n.ts'

const fr: Translation<typeof uploadText.en> = {
  'state.queued': 'En attente',
  'state.uploading': 'Téléversement',
  'state.committing': 'Ajout en cours',
  'state.done': 'Ajouté',
  'state.conflict': 'Nom déjà utilisé',
  'state.error': 'Échec',
  'state.refused': 'Non téléversé',
  'state.canceled': 'Annulé',
  'summary.waiting': { one: '{count} fichier attend votre réponse', other: '{count} fichiers attendent votre réponse' },
  'summary.progress': 'Téléversement du fichier {current} sur {total} · {percent}',
  'summary.failed': {
    one: '{count} fichier n’a pas pu être téléversé',
    other: '{count} fichiers n’ont pas pu être téléversés',
  },
  'summary.done': { one: '{count} fichier téléversé', other: '{count} fichiers téléversés' },
  'tray.label': 'Téléversements',
  'tray.close': 'Fermer la liste des téléversements',
  'tray.retry': 'Réessayer',
  'tray.cancel': 'Annuler {name}',
  'tray.dismiss': 'Retirer {name}',
  'conflict.title': 'Un fichier nommé «\u00a0{name}\u00a0» existe déjà',
  'conflict.new': 'Nouveau\u00a0: {size} · {date}',
  'conflict.legend': 'Que faire?',
  'conflict.keepBoth': 'Conserver les deux',
  'conflict.replace': 'Remplacer',
  'conflict.toTrash': 'L’ancien fichier est mis à la corbeille.',
  'conflict.deleted': 'L’ancien fichier est supprimé définitivement.',
  'conflict.skip': 'Ignorer',
  'conflict.all': {
    one: 'Faire de même pour {count} autre conflit',
    other: 'Faire de même pour {count} autres conflits',
  },
  'conflict.cancelAll': 'Tout annuler',
  'conflict.continue': 'Continuer',
  'error.busy': 'Le serveur est occupé. Réessayez dans un instant.',
  'error.skipped': 'Ignoré',
  'error.tooBig':
    '«\u00a0{name}\u00a0» fait {size}. Dans le navigateur, ce serveur accepte les fichiers d’au plus {max}. Les fichiers plus volumineux peuvent être ajoutés avec WebDAV.',
  'error.refused': '«\u00a0{name}\u00a0»\u00a0: {reason}',
}
export default fr
