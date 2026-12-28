import type { Translation } from 'haraka/i18n'
import hint from '../auth/web/sign-in-hint.fr-CA.ts'
import type { signin } from './auth.i18n.ts'

const fr: Translation<typeof signin.en> = {
  'login.subtitle': 'Connectez-vous à votre boîte aux lettres',
  'login.email': 'Adresse courriel',
  'login.password': 'Mot de passe',
  'login.code': 'Code d’authentification',
  'login.remember': 'Garder ma session ouverte sur cet appareil',
  'login.submit': 'Se connecter',
  'login.busy': 'Connexion en cours…',
  'login.or': 'ou',
  'login.passkey': 'Utiliser une clé d’accès',
  'passkey.noneChosen': 'Aucune clé d’accès n’a été choisie.',
  hint: hint.hint,
  'error.withHint': '{message}. {hint}',
  'error.code': 'Saisissez le code de votre application d’authentification',
  'error.credentials': 'Nom d’utilisateur ou mot de passe incorrect',
  'error.codeOrPassword': 'Mot de passe ou code incorrect',
  'error.passkey': 'Cette clé d’accès n’a pas été acceptée',
  'error.tooMany': 'Trop de tentatives; réessayez plus tard',
  'error.failed': 'Échec de la connexion ({status})',
  'error.service': 'Le service de connexion a répondu {status}',
  'error.signOutEverywhere': 'Impossible de vous déconnecter partout ({status})',
}
export default fr
