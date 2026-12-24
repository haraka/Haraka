import type { Translation } from 'haraka/i18n'
import type { adminCertificates } from './certificates.i18n.ts'

const fr: Translation<typeof adminCertificates.en> = {
  title: 'Certificats',
  loading: 'Chargement des certificats…',
  installed: 'Installés',
  'installed.empty': 'Aucun certificat émis par l’API d’administration.',
  'installed.empty.detail': 'Les points d’écoute utilisent les fichiers de tls.ini.',
  'table.certificates': 'Certificats',
  'col.names': 'Noms',
  'col.expires': 'Expire le',
  'col.issuer': 'Émetteur',
  'col.source': 'Source',
  'col.status': 'État',
  'col.created': 'Créé le',
  'col.actions': 'Actions',
  'source.acme': 'acme',
  'source.file': 'fichier',
  orders: 'Commandes ACME',
  'orders.empty': 'Aucune commande.',
  'order.pending': 'en attente',
  'order.ready': 'prête',
  'order.valid': 'valide',
  'order.invalid': 'non valide',
  'order.refresh': 'Actualiser',
  'form.title': 'Commander un certificat (ACME HTTP-01)',
  'form.names': 'Noms d’hôte (séparés par des espaces ou des virgules)',
  'form.submit': 'Commander le certificat',
  'form.notHosts': 'Noms d’hôte non valides\u00a0: {names}',
  'form.noneGiven': '(aucun nom fourni)',
  'form.ordered': 'Certificat commandé pour {names}',
}
export default fr
