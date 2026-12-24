import { defineNamespace, registerCatalog } from 'haraka/i18n'

/** What each OAuth scope asks for, as the consent page shows it. The keys are the scope names. */
export const scopeText = defineNamespace('mcp-scopes', {
  'mail:read': 'Read and search your mail',
  'mail:write': 'Write drafts, move, flag and delete mail',
  'mail:send': 'Send mail as you',
  'calendar:read': 'Read your calendars and free/busy',
  'calendar:write': 'Create, change and delete events',
  'contacts:read': 'Read your contacts',
  'contacts:write': 'Create and change contacts',
  'files:read': 'Read your files and folders',
  'files:write': 'Add, change and delete files',
  'filters:write': 'Read and change your mail filters (Sieve)',
  admin: 'Operate the server: queue, accounts, health, DNS',
} as const)

registerCatalog('mcp-scopes', 'fr-CA', () => import('./scopes.fr-CA.ts'))
