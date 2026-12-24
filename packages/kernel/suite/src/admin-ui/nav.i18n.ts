import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const adminNav = defineNamespace('admin-nav', {
  'section.dashboard': 'Dashboard',
  'section.domains': 'Domains',
  'section.accounts': 'Accounts',
  'section.groups': 'Groups & lists',
  'section.aliases': 'Aliases',
  'section.tenants': 'Tenants',
  'section.queue': 'Queue',
  'section.bulk': 'Bulk queue',
  'section.egress': 'Egress IPs',
  'section.shaping': 'Shaping',
  'section.bans': 'Bans',
  'section.certificates': 'Certificates',
  'section.retention': 'Retention',
  'section.suppression': 'Suppression',
  'section.me': 'My account',
  'badge.held': { one: '{count} held post to decide', other: '{count} held posts to decide' },
  'badge.dns': { one: '{count} domain with DNS problems', other: '{count} domains with DNS problems' },
  'badge.dnsWarnings': { one: '{count} domain with DNS warnings', other: '{count} domains with DNS warnings' },
  'badge.certificates': { one: '{count} failed certificate order', other: '{count} failed certificate orders' },
  'badge.blocklists': {
    one: '{count} listing of a sending address on a DNS blocklist',
    other: '{count} listings of sending addresses on DNS blocklists',
  },
  'badge.password': 'Change the generated admin password',
  'attention.held': '{address}: {count} held for moderation',
  'attention.video': {
    one: '{count} booking page asks for video calls but no video provider is loaded',
    other: '{count} booking pages ask for video calls but no video provider is loaded',
  },
  'attention.storage': 'Storage cleanup is failing',
  'attention.storage.detail': 'See Storage below.',
} as const)

registerCatalog('admin-nav', 'fr-CA', () => import('./nav.fr-CA.ts'))
