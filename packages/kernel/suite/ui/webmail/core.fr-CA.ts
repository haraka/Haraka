import type { Translation } from 'haraka/i18n'
import type { core } from './core.i18n.ts'

const fr: Translation<typeof core.en> = {
  'language.label': 'Langue',
  'language.automatic': 'Automatique',
  'language.english': 'English',
  'language.french': 'Français (Canada)',
  'language.help':
    'Le mode automatique suit la langue de votre navigateur. Votre choix s’applique à tous les appareils où vous vous connectez.',
}
export default fr
