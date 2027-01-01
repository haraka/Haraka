import type { Translation } from 'haraka/i18n'
import type { palette } from './palette.i18n.ts'

const fr: Translation<typeof palette.en> = {
  title: 'Palette de commandes',
  input: 'Saisir une commande ou une recherche',
  recent: 'Récentes',
  none: 'Aucune commande correspondante',
  count: { one: '{count} commande', other: '{count} commandes' },
  current: 'actuel',
  'group.go': 'Aller à',
  'group.general': 'Général',
  'cmd.goTo': 'Aller à : {place}',
  'cmd.compose': 'Rédiger un nouveau message',
  'cmd.settings': 'Paramètres',
  'cmd.settingsPage': 'Paramètres : {page}',
  'cmd.setting': '{name} : {value}',
  'cmd.shortcuts': 'Afficher les raccourcis clavier',
  'kw.go': 'ouvrir dossier boîte',
  'kw.compose': 'nouveau message écrire courriel',
  'kw.search': 'trouver chercher',
  'kw.settings': 'ouvrir préférences options',
  'kw.appearance': 'apparence couleur mode',
  'kw.composeWindow': 'fenêtre rédaction ancrée volet complet flottante écrire',
  'kw.shortcuts': 'touches aide raccourcis',
  'kw.signOut': 'déconnexion quitter',
}
export default fr
