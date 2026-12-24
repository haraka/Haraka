import type { Translation } from 'haraka/i18n'
import type { appsText } from './grants.i18n.ts'

const fr: Translation<typeof appsText.en> = {
  'scope.mailRead': 'Lire les courriels',
  'scope.mailWrite': 'Organiser les courriels (déplacer, marquer, supprimer)',
  'scope.mailSend': 'Envoyer des courriels',
  'scope.calendarRead': 'Lire les calendriers',
  'scope.calendarWrite': 'Modifier les calendriers',
  'scope.contactsRead': 'Lire les contacts',
  'scope.contactsWrite': 'Modifier les contacts',
  'scope.filtersWrite': 'Modifier les filtres',
  'scope.filesRead': 'Lire les fichiers',
  'scope.filesWrite': 'Modifier les fichiers',
  'scope.admin': 'Administrer le serveur',
  'grant.unknown': 'inconnue',
  'grant.limit': {
    one: 'Accès limité aux courriels du dernier jour.',
    other: 'Accès limité aux courriels des {count} derniers jours.',
  },
  'grant.dates': 'Connexion\u00a0: {connected} · dernière utilisation\u00a0: {used}',
  'error.status': 'Le serveur a répondu {status}',
  title: 'Applications connectées',
  intro:
    'Applications que vous avez autorisées à utiliser votre compte, comme les assistants d’IA. Déconnectez celles que vous n’utilisez plus.',
  loading: 'Chargement…',
  unavailable: 'Ce serveur n’offre pas d’applications connectées.',
  none: 'Aucune application n’est connectée.',
  disconnect: 'Déconnecter',
  access: 'Accès',
  'confirm.title': 'Déconnecter {client}?',
  'confirm.message': 'Cette application perdra immédiatement l’accès à votre compte.',
  disconnected: 'Application déconnectée\u00a0: {client}',
}
export default fr
