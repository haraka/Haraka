import { defineNamespace, registerCatalog } from 'haraka/i18n'

/** The words the queue, bulk, egress, shaping, bans and dashboard screens share. */
export const adminOperations = defineNamespace('admin-operations', {
  refresh: 'Refresh',
  actions: 'Actions',
  any: 'Any',
  reason: 'Reason',
  state: 'State',
  oldest: 'Oldest',
  nextAttempt: 'Next attempt',
  'status.ready': 'Ready',
  'status.deferred': 'Deferred',
  'status.leased': 'Being delivered',
  'status.quarantined': 'Quarantined',
  'page.previous': 'Previous page',
  'page.next': 'Next page',
  'loading.queue': 'Loading the queue…',
  'duration.15m': '15 minutes',
  'duration.1h': '1 hour',
  'duration.1d': '1 day',
  'duration.7d': '7 days',
  'duration.30d': '30 days',
} as const)

registerCatalog('admin-operations', 'fr-CA', () => import('./operations.fr-CA.ts'))
