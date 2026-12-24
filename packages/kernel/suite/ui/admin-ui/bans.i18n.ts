import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const adminBans = defineNamespace('admin-bans', {
  'problem.target': 'Enter an IPv4 or IPv6 address, or a CIDR range such as 192.0.2.0/24.',
  'problem.duration': 'Enter a duration such as 15m, 2h or 7d.',
  banned: 'Banned {target}',
  unbanned: 'Unbanned {target}',
  unlocked: 'Unlocked {username}',
  intro: 'Addresses are banned automatically after repeated failed sign-ins (ban.ini). IPv6 bans cover the /64.',
  loading: 'Loading bans…',
  empty: 'No active bans.',
  'table.label': 'Active bans',
  'col.target': 'Address or range',
  'col.until': 'Until',
  unban: 'Unban',
  'unban.confirm': 'Lift the ban on {target}?',
  'ban.title': 'Ban an address',
  'ban.target': 'Address or CIDR range',
  'ban.targetPlaceholder': '192.0.2.1 or 2001:db8::/48',
  'ban.duration': 'Duration',
  'ban.submit': 'Ban',
  'unlock.title': 'Unlock an account',
  'unlock.intro': 'An account is locked after too many failed sign-ins (ban.ini account_threshold).',
  'unlock.username': 'Username',
  'unlock.submit': 'Unlock',
} as const)

registerCatalog('admin-bans', 'fr-CA', () => import('./bans.fr-CA.ts'))
