import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const adminStorage = defineNamespace('admin-storage', {
  'usage.used': 'Used',
  'usage.mail': 'Mail',
  'usage.files': 'Files',
  'usage.limited': '{used} of {limit}',
  'usage.unlimited': '{used} (no limit)',
  'usage.mailValue': { one: '{size}, {count} message', other: '{size}, {count} messages' },
  'usage.filesValue': { one: '{size}, {count} item', other: '{size}, {count} items' },
  'usage.filesValueOf': { one: '{size}, {count} item of {max}', other: '{size}, {count} items of {max}' },
  'job.off': 'Turned off',
  'job.never': 'Has not run yet',
  'job.ran': 'Ran {when}',
  'job.failed.neverOk': 'Failed {when}: {error} (never succeeded)',
  'job.failed.lastOk': 'Failed {when}: {error} (last succeeded {ok})',
} as const)

registerCatalog('admin-storage', 'fr-CA', () => import('./storage.fr-CA.ts'))
