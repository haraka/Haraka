import type { Translation } from 'haraka/i18n'
import type { signin } from './auth.i18n.ts'

const fr: Translation<typeof signin.en> = {
  'login.subtitle': 'Connectez-vous à votre boîte aux lettres',
  'login.email': 'Adresse courriel',
  'login.password': 'Mot de passe',
  'login.code': 'Code d’authentification',
  'login.remember': 'Garder ma session ouverte sur cet appareil',
  'login.submit': 'Se connecter',
  'login.busy': 'Connexion en cours…',
  hint: 'Vérifiez votre mot de passe. Après plusieurs tentatives échouées, la connexion est suspendue pendant quelques minutes.',
  'error.withHint': '{message}. {hint}',
  'error.code': 'Saisissez le code de votre application d’authentification',
  'error.credentials': 'Nom d’utilisateur ou mot de passe incorrect',
  'error.codeOrPassword': 'Mot de passe ou code incorrect',
  'error.tooMany': 'Trop de tentatives; réessayez plus tard',
  'error.failed': 'Échec de la connexion ({status})',
  'error.service': 'Le service de connexion a répondu {status}',
  'error.signOutEverywhere': 'Impossible de se déconnecter partout ({status})',
}
export default fr
