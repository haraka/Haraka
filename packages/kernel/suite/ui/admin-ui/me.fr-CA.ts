import type { Translation } from 'haraka/i18n'
import type { adminMe } from './me.i18n.ts'

const fr: Translation<typeof adminMe.en> = {
  title: 'Mon compte',
  username: 'Nom d’utilisateur',
  addresses: 'Adresses',
  roles: 'Rôles',
  'language.title': 'Langue',
  'language.label': 'Langue',
  'language.automatic': 'Automatique',
  'language.english': 'English',
  'language.french': 'Français (Canada)',
  'language.help':
    'Le mode automatique suit la langue de votre navigateur. Votre choix s’applique à tous les appareils où vous vous connectez.',
  'language.deviceOnly':
    'Cette connexion n’a pas de boîte aux lettres associée\u00a0: votre choix est conservé sur cet appareil seulement.',
  'files.title': 'Fichiers',
  'files.intro':
    'Montez vos fichiers dans le Finder, l’Explorateur de fichiers ou rclone à l’aide de cette adresse, de votre adresse courriel et d’un mot de passe d’application.',
  'files.copyName': 'adresse WebDAV',
  'signout.title': 'Se déconnecter partout',
  'signout.note':
    'Déconnecte tous les navigateurs et appareils de ce compte, y compris celui-ci, déconnecte les applications connectées et révoque les mots de passe d’application. Le mot de passe reste en vigueur.',
  'signout.confirm':
    'Fermer toutes vos sessions, déconnecter vos applications et révoquer vos mots de passe d’application?',
  'password.title': 'Changer le mot de passe',
  'password.current': 'Mot de passe actuel',
  'password.new': 'Nouveau mot de passe',
  'password.repeat': 'Répéter le nouveau mot de passe',
  'password.done': 'Mot de passe changé. Les autres sessions de ce compte ont été fermées.',
  'password.doneRevoked':
    'Mot de passe changé. Les autres sessions de ce compte ont été fermées et ses mots de passe d’application, révoqués.',
  'twostep.title': 'Connexion en deux étapes',
  'twostep.status': 'État\u00a0: {state}',
  'twostep.on': 'activée',
  'twostep.off': 'désactivée',
  'twostep.intro':
    'Lorsqu’elle est activée, la connexion demande un code d’une application d’authentification, et les clients de courriel ont besoin de mots de passe d’application.',
  'twostep.problem.code': 'Saisissez les six chiffres que votre application affiche.',
  'twostep.enabled': 'La connexion en deux étapes est activée',
  'twostep.disabled': 'La connexion en deux étapes est désactivée',
  'twostep.offCode': 'Code pour la désactiver',
  'twostep.turnOff': 'Désactiver',
  'twostep.qr': 'Code QR pour votre application d’authentification',
  'twostep.scan': 'Numérisez le code avec une application d’authentification ou saisissez cette clé\u00a0:',
  'twostep.copyName': 'clé d’authentification',
  'twostep.appCode': 'Code de l’application',
  'twostep.turnOn': 'Activer',
  'twostep.cancel': 'Annuler',
  'twostep.setup': 'Configurer la connexion en deux étapes',
  'passkeys.title': 'Clés d’accès',
  'passkeys.intro':
    'Une clé d’accès vous connecte sans mot de passe\u00a0: votre appareil vérifie votre empreinte digitale, votre visage ou votre NIP.',
  'passkeys.empty': 'Aucune clé d’accès.',
  'passkeys.default': 'clé d’accès',
  'passkeys.col.label': 'Étiquette',
  'passkeys.col.added': 'Ajout',
  'passkeys.col.lastUsed': 'Dernière utilisation',
  'passkeys.col.actions': 'Actions',
  'passkeys.never': 'jamais',
  'passkeys.remove': 'Retirer',
  'passkeys.remove.confirm': 'Retirer la clé d’accès «\u00a0{name}\u00a0»?',
  'passkeys.removed': 'Clé d’accès «\u00a0{name}\u00a0» retirée',
  'passkeys.form.label': 'Étiquette de la clé d’accès',
  'passkeys.form.placeholder': 'p. ex. Portable',
  'passkeys.form.submit': 'Ajouter une clé d’accès',
  'passkeys.added': 'Clé d’accès «\u00a0{name}\u00a0» ajoutée',
  'passkeys.unsupported': 'Ce navigateur ne prend pas en charge les clés d’accès.',
}
export default fr
