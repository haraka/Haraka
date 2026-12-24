import type { Translation } from 'haraka/i18n'
import type { adminNav } from './nav.i18n.ts'

const fr: Translation<typeof adminNav.en> = {
  'section.dashboard': 'Tableau de bord',
  'section.domains': 'Domaines',
  'section.accounts': 'Comptes',
  'section.groups': 'Groupes et listes',
  'section.aliases': 'Alias',
  'section.tenants': 'Locataires',
  'section.queue': 'File d’attente',
  'section.bulk': 'File d’envoi en masse',
  'section.egress': 'IP de sortie',
  'section.shaping': 'Régulation',
  'section.bans': 'Bannissements',
  'section.certificates': 'Certificats',
  'section.retention': 'Conservation',
  'section.suppression': 'Exclusions',
  'section.me': 'Mon compte',
  'badge.held': { one: '{count} message retenu à traiter', other: '{count} messages retenus à traiter' },
  'badge.dns': { one: '{count} domaine avec des problèmes DNS', other: '{count} domaines avec des problèmes DNS' },
  'badge.dnsWarnings': {
    one: '{count} domaine avec des avertissements DNS',
    other: '{count} domaines avec des avertissements DNS',
  },
  'badge.certificates': {
    one: '{count} commande de certificat échouée',
    other: '{count} commandes de certificat échouées',
  },
  'badge.blocklists': {
    one: '{count} inscription d’une adresse d’envoi sur une liste de blocage DNS',
    other: '{count} inscriptions d’adresses d’envoi sur des listes de blocage DNS',
  },
  'badge.password': 'Changez le mot de passe d’administration généré',
  'attention.held': '{address}\u00a0: {count} en attente de modération',
  'attention.video': {
    one: '{count} page de réservation demande des appels vidéo, mais aucun fournisseur vidéo n’est chargé',
    other: '{count} pages de réservation demandent des appels vidéo, mais aucun fournisseur vidéo n’est chargé',
  },
  'attention.storage': 'Le nettoyage du stockage échoue',
  'attention.storage.detail': 'Voir la section Stockage ci-dessous.',
}
export default fr
