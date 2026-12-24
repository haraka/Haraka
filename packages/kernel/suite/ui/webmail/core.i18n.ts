import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const core = defineNamespace('webmail-core', {
  'language.label': 'Language',
  'language.automatic': 'Automatic',
  'language.english': 'English',
  'language.french': 'Français (Canada)',
  'language.help': 'Automatic follows your browser’s language. Your choice applies on every device you sign in on.',
} as const)

registerCatalog('webmail-core', 'fr-CA', () => import('./core.fr-CA.ts'))
