import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const jmapText = defineNamespace('webmail-jmap', {
  'error.noAccount': 'the session has no primary mail account',
  'error.expired': 'the session has expired',
  'error.noResponse': 'no response',
} as const)

registerCatalog('webmail-jmap', 'fr-CA', () => import('./client.fr-CA.ts'))
