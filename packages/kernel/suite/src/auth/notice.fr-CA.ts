import type { Translation } from 'haraka/i18n'
import type { passwordNotice } from './notice.i18n.ts'

const fr: Translation<typeof passwordNotice.en> = {
  'from.name': 'Haraka sur {server}',
  subject: '[{server}] Votre mot de passe a été modifié',
  changed: 'Le mot de passe du compte {account} sur {server} a été modifié le {date} UTC.',
  'signed-out':
    'Les sessions Web et les applications de courriel connectées avec l’ancien mot de passe ont été déconnectées. Les clés d’accès permettent toujours de se connecter.',
  'app-passwords.revoked': 'Les mots de passe d’application ont été révoqués.',
  'app-passwords.kept': 'Les mots de passe d’application n’ont pas été révoqués.',
  unexpected: 'Si vous ne vous attendiez pas à ce changement, avertissez sans tarder l’administration du serveur.',
}
export default fr
