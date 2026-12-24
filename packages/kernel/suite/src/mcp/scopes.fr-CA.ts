import type { Translation } from 'haraka/i18n'
import type { scopeText } from './scopes.i18n.ts'

const fr: Translation<typeof scopeText.en> = {
  'mail:read': 'Lire et rechercher vos courriels',
  'mail:write': 'Rédiger des brouillons, déplacer, marquer et supprimer des courriels',
  'mail:send': 'Envoyer des courriels en votre nom',
  'calendar:read': 'Lire vos calendriers et vos disponibilités',
  'calendar:write': 'Créer, modifier et supprimer des événements',
  'contacts:read': 'Lire vos contacts',
  'contacts:write': 'Créer et modifier des contacts',
  'files:read': 'Lire vos fichiers et vos dossiers',
  'files:write': 'Ajouter, modifier et supprimer des fichiers',
  'filters:write': 'Lire et modifier vos filtres de courriels (Sieve)',
  admin: 'Exploiter le serveur\u00a0: file d’attente, comptes, état de santé, DNS',
}
export default fr
