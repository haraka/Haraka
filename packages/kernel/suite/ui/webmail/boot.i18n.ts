import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const boot = defineNamespace('webmail-boot', {
  loading: 'Loading…',
  failed: 'The webmail could not start: {message}',
} as const)

registerCatalog('webmail-boot', 'fr-CA', () => import('./boot.fr-CA.ts'))
