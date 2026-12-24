import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const adminFormat = defineNamespace('admin-format', {
  'time.now': 'just now',
  'time.in.minutes': 'in {count} min',
  'time.in.hours': 'in {count} h',
  'time.in.days': 'in {count} d',
  'time.ago.minutes': '{count} min ago',
  'time.ago.hours': '{count} h ago',
  'time.ago.days': '{count} d ago',
  'time.utc': '{date} {time} UTC',
  'size.unlimited': 'unlimited',
  'size.b': '{value} B',
  'size.kb': '{value} KB',
  'size.mb': '{value} MB',
  'size.gb': '{value} GB',
  'size.tb': '{value} TB',
  'password.short': {
    one: 'The password needs at least {count} character.',
    other: 'The password needs at least {count} characters.',
  },
  'password.mismatch': 'The two passwords differ.',
  'quota.storage': 'Storage quota: use a size like 2 GB, 500 MB, or leave it empty for unlimited.',
  'quota.counts': 'Message and mailbox quotas are whole numbers.',
} as const)

registerCatalog('admin-format', 'fr-CA', () => import('./format.fr-CA.ts'))
