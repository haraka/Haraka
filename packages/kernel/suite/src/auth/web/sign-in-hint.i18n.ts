import { defineNamespace, registerCatalog } from 'haraka/i18n'

/**
 * Shown under every failed web sign-in, whatever the cause: a lock answers as a wrong password, so the same words for
 * every failure tell a locked user what may be going on without telling anyone else whether an account exists.
 */
export const signInHint = defineNamespace('auth-sign-in-hint', {
  hint: 'Check your password. After many failed attempts, sign-in is paused for a few minutes.',
} as const)

registerCatalog('auth-sign-in-hint', 'fr-CA', () => import('./sign-in-hint.fr-CA.ts'))
