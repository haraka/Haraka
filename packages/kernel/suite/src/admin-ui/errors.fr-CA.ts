import type { Translation } from 'haraka/i18n'
import hint from '../auth/web/sign-in-hint.fr-CA.ts'
import type { adminErrors } from './errors.i18n.ts'

const fr: Translation<typeof adminErrors.en> = {
  'error.unauthenticated': 'Votre session est terminée. Connectez-vous de nouveau.',
  'error.invalid-credentials': 'Nom d’utilisateur, mot de passe ou code incorrect.',
  'error.too-many-attempts': 'Trop de tentatives. Attendez quelques minutes, puis réessayez.',
  'error.totp-required': 'Saisissez le code à six chiffres de votre application d’authentification.',
  'error.csrf':
    'La requête a été refusée, car elle pourrait provenir d’un autre site. Rechargez la page, puis réessayez.',
  'error.forbidden': 'Vous n’avez pas les droits d’accès nécessaires pour effectuer cette action.',
  'error.not-found': 'Introuvable. L’élément a peut-être été supprimé, ou il appartient à un autre locataire.',
  'error.conflict': 'Cet élément existe déjà.',
  'error.in-use': 'Cet élément est encore utilisé. Retirez d’abord ce qui en dépend.',
  'error.weak-password': 'Le mot de passe est trop court.',
  'error.read-only-directory': 'L’annuaire est en lecture seule (LDAP). Faites ce changement dans l’annuaire lui-même.',
  'error.temporarily-unavailable': 'Le service est temporairement indisponible. Réessayez dans un instant.',
  'error.totp-enrolled': 'La connexion en deux étapes est déjà activée. Désactivez-la d’abord.',
  'error.totp-not-pending': 'La configuration a expiré. Recommencez.',
  'error.totp-not-enrolled': 'La connexion en deux étapes n’est pas activée.',
  'error.webauthn-unsupported': 'Cet annuaire ne prend pas en charge les clés d’accès.',
  'error.webauthn-invalid': 'La clé d’accès n’a pas pu être vérifiée.',
  'error.webauthn-not-pending': 'La demande de clé d’accès a expiré. Recommencez.',
  'error.acme-disabled': 'ACME n’est pas activé sur ce serveur\u00a0: définissez [acme] enabled=true dans onboard.ini.',
  'error.dkim-active': 'Cette clé est la clé active. Activez d’abord une autre clé.',
  'error.key-active': 'Cette clé est la clé active. Activez d’abord une autre clé.',
  'error.key-retiring':
    'Les messages signés avec cette clé retirée peuvent encore être vérifiés. Conservez la clé et son enregistrement DNS pendant un certain temps.',
  'error.dkim-not-published':
    'L’enregistrement DKIM n’est pas encore visible dans le DNS. Publiez-le, attendez la fin de sa durée de vie (TTL), puis réessayez.',
  'error.operator-required':
    'Le serveur a refusé cette route d’exploitation\u00a0: les routes de la file d’attente, des explications et des métriques exigent une connexion d’exploitant, le jeton d’administration de http.ini ou, si aucun jeton n’est défini, un client en boucle locale.',
  'error.app-password-not-allowed':
    'Les mots de passe d’application ne servent pas à cette action. Connectez-vous avec le mot de passe du compte.',
  'error.body-too-large': 'Les données sont trop volumineuses pour être envoyées.',
  'error.dns-lookup-failed': 'La résolution DNS a échoué. Réessayez dans un instant.',
  'error.dnsbl-disabled':
    'La vérification des listes de blocage DNS est désactivée\u00a0: définissez [dnsbl] enabled=true dans onboard.ini.',
  'error.invalid-domain': 'Ce nom de domaine n’est pas valide.',
  'error.invalid-json': 'Le serveur n’a pas pu lire la requête. Rechargez la page, puis réessayez.',
  'error.invalid-request': 'Le serveur n’a pas accepté la requête.',
  'error.method-not-allowed': 'Le serveur n’autorise pas cette action ici.',
  'error.no-web-auth': 'La connexion Web n’est pas configurée sur ce serveur.',
  'error.rate-limited': 'Trop de requêtes. Patientez un instant, puis réessayez.',
  'error.reauth-required': 'Ce changement exige une connexion récente. Confirmez votre mot de passe, puis réessayez.',
  'error.totp-unsupported': 'Cet annuaire ne prend pas en charge la connexion en deux étapes.',
  'error.unsupported-media-type': 'Le serveur ne peut pas lire ce type de données.',
  'error.network': 'Impossible de joindre le serveur. Vérifiez votre connexion, puis réessayez.',
  'error.unmapped': 'Réponse du serveur\u00a0: {status} ({detail})',
  'error.status': 'Le serveur a répondu {status}.',
  'error.withDetail': '{message} ({detail})',
  'health.notReady': 'pas prêt',
  'signin.hint': hint.hint,
}
export default fr
