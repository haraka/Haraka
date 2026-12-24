import type { Translation } from 'haraka/i18n'
import type { adminStorage } from './storage.i18n.ts'

const fr: Translation<typeof adminStorage.en> = {
  'usage.used': 'Utilisé',
  'usage.mail': 'Courriel',
  'usage.files': 'Fichiers',
  'usage.limited': '{used} sur {limit}',
  'usage.unlimited': '{used} (sans limite)',
  'usage.mailValue': { one: '{size}, {count} message', other: '{size}, {count} messages' },
  'usage.filesValue': { one: '{size}, {count} élément', other: '{size}, {count} éléments' },
  'usage.filesValueOf': { one: '{size}, {count} élément sur {max}', other: '{size}, {count} éléments sur {max}' },
  'job.off': 'Tâche désactivée',
  'job.never': 'Aucune exécution pour l’instant',
  'job.ran': 'Dernière exécution {when}',
  'job.failed.neverOk': 'Échec {when}\u00a0: {error} (aucune réussite à ce jour)',
  'job.failed.lastOk': 'Échec {when}\u00a0: {error} (dernière réussite {ok})',
}
export default fr
