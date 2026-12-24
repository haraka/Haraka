import type { Translation } from 'haraka/i18n'
import type { adminConnected } from './connected.i18n.ts'

const fr: Translation<typeof adminConnected.en> = {
  title: 'Applications connectées',
  intro: 'Assistants d’IA et autres applications que vous avez autorisés à utiliser votre courriel au moyen de MCP.',
  empty: 'Aucune application connectée.',
  'col.app': 'Application',
  'col.access': 'Accès',
  'col.connected': 'Connexion',
  'col.lastUsed': 'Dernière utilisation',
  'col.actions': 'Actions',
  history: {
    one: 'limité au dernier jour de courriels',
    other: 'limité aux {count} derniers jours de courriels',
  },
  disconnect: 'Déconnecter',
  'disconnect.confirm': 'Déconnecter «\u00a0{client}\u00a0»? L’application perd son accès immédiatement.',
  disconnected: 'Application «\u00a0{client}\u00a0» déconnectée',
}
export default fr
