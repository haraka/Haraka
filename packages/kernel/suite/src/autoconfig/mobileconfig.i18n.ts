import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const profileNames = defineNamespace('autoconfig-profile', {
  calendars: '{name} calendars',
  contacts: '{name} contacts',
} as const)

registerCatalog('autoconfig-profile', 'fr-CA', () => import('./mobileconfig.fr-CA.ts'))
