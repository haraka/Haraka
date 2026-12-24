import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const signin = defineNamespace('webmail-signin', {
  'login.subtitle': 'Sign in to your mailbox',
  'login.email': 'Email address',
  'login.password': 'Password',
  'login.code': 'Authentication code',
  'login.remember': 'Keep me signed in on this device',
  'login.submit': 'Sign in',
  'login.busy': 'Signing in…',
  hint: 'Check your password. After many failed attempts, sign-in is paused for a few minutes.',
  'error.withHint': '{message}. {hint}',
  'error.code': 'Enter the code from your authenticator app',
  'error.credentials': 'Wrong username or password',
  'error.codeOrPassword': 'Wrong password or code',
  'error.tooMany': 'Too many attempts; try again later',
  'error.failed': 'Sign-in failed ({status})',
  'error.service': 'The sign-in service answered {status}',
  'error.signOutEverywhere': 'Signing out everywhere failed ({status})',
} as const)

registerCatalog('webmail-signin', 'fr-CA', () => import('./auth.fr-CA.ts'))
