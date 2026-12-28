import type { Translation } from 'haraka/i18n'
import type { masked } from './masked.i18n.ts'

const fr: Translation<typeof masked.en> = {
  title: 'Adresses masquées',
  unsupported: 'Ce serveur n’offre pas d’adresses masquées.',
  empty: 'Aucune adresse masquée pour l’instant.',
  'new.label': 'Nouvelle adresse masquée',
  'new.description': 'Étiquette',
  'new.description.hint': 'À quoi elle sert',
  'new.site': 'Site',
  'new.create': 'Créer',
  'state.pending': 'En attente',
  'state.enabled': 'Activée',
  'state.disabled': 'Désactivée\u00a0: courriels à la corbeille',
  'state.deleted': 'Supprimée\u00a0: courriels refusés',
  'row.copy': 'Copier',
  'row.copyLabel': 'Copier {address}',
  'row.disableLabel': 'Désactiver {address}',
  'row.enableLabel': 'Activer {address}',
  'row.deleteLabel': 'Supprimer {address}',
  'row.createdLast': 'Créée\u00a0: {created} · dernier message\u00a0: {last}',
  'row.createdNone': 'Créée\u00a0: {created} · aucun message pour l’instant',
  'row.disable': 'Désactiver',
  'row.enable': 'Activer',
  'row.delete': 'Supprimer',
  'row.deleteTitle': 'Supprimer {address}?',
  'row.deleteMessage': 'Les courriels envoyés à cette adresse seront refusés.',
}
export default fr
