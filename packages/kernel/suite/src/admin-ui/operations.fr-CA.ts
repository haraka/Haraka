import type { Translation } from 'haraka/i18n'
import type { adminOperations } from './operations.i18n.ts'

const fr: Translation<typeof adminOperations.en> = {
  refresh: 'Actualiser',
  actions: 'Actions',
  any: 'Tous',
  reason: 'Motif',
  state: 'État',
  oldest: 'Plus ancien',
  nextAttempt: 'Prochaine tentative',
  'status.ready': 'Prêt',
  'status.deferred': 'Différé',
  'status.leased': 'En cours de livraison',
  'status.quarantined': 'En quarantaine',
  'page.previous': 'Page précédente',
  'page.next': 'Page suivante',
  'loading.queue': 'Chargement de la file d’attente…',
  'duration.15m': '15 minutes',
  'duration.1h': '1 heure',
  'duration.1d': '1 jour',
  'duration.7d': '7 jours',
  'duration.30d': '30 jours',
}
export default fr
