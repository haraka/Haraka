import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const sieveDefaults = defineNamespace('sieve-defaults', {
  'vacation.subject': 'Automated reply',
  'notify.subject': 'New mail',
} as const)

registerCatalog('sieve-defaults', 'fr-CA', () => import('./defaults.fr-CA.ts'))
