import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const adminBlocklists = defineNamespace('admin-blocklists', {
  'banner.label': 'Blocklist status',
  'banner.head': {
    one: 'A sending address of this server is on a DNS blocklist: receivers that use it reject the mail, or file it as spam.',
    other:
      '{count} sending addresses of this server are on a DNS blocklist: receivers that use it reject the mail, or file it as spam.',
  },
  'banner.see': 'See the blocklists',
  'banner.item': '{address} on {list}',
  'banner.removal': 'Ask for removal',
  'banner.more': '{count} more on the Domains page',
  'status.muted': 'Muted until {time}',
  'status.listed': 'Listed',
  'status.unknown': 'Could not check',
  'row.clean': { one: 'not listed on {count} more', other: 'not listed on {count} more' },
  'row.since': 'since {time}',
  'row.latest': 'Latest check: {reason}',
  'row.unmute': 'Unmute',
  'row.mute.label': 'Mute {address} on {list} for',
  'row.mute.choose': 'Mute for…',
  'mute.1': '1 day',
  'mute.7': '1 week',
  'mute.30': '30 days',
  'card.title': 'Blocklists',
  'card.intro':
    "This server's own sending addresses (onboard.ini {ipv4} and {ipv6}, and the egress sources of shaping pools) are checked against DNS blocklists once a day. The operators get a mail when an address is listed or delisted.",
  'card.loading': 'Loading blocklists…',
  'card.off': 'Checks are off: onboard.ini [dnsbl] enabled = false',
  'card.last': 'Last checked {time}',
  'card.notChecked': 'Not checked yet',
  'card.checking': 'Checking…',
  'card.check': 'Check now',
  'card.none':
    "No public sending address is configured, so none is checked. Set this server's public addresses in onboard.ini {ipv4} and {ipv6} (what {quickstart} writes), or the {address} of an egress source in shaping.yaml.",
  'card.skipped': 'Not checked: {items}.',
  'card.skipped.item': '{value} ({reason})',
  'skip.range': 'a range: only single addresses are checked',
  'skip.notAddress': 'not an address',
  'skip.notPublic': 'not a public address',
  'card.more': {
    one: '{count} more configured address is not checked: at most 32 are.',
    other: '{count} more configured addresses are not checked: at most 32 are.',
  },
  'table.label': 'Blocklist listings',
  'col.address': 'Address',
  'col.list': 'List',
  'col.status': 'Status',
  'col.answer': 'Answer',
  'col.actions': 'Actions',
  'clean.line': '{address}: {status}',
  'clean.unchecked': 'not checked yet',
  'clean.count': { one: 'not listed on {count} list', other: 'not listed on {count} lists' },
  spamhaus:
    'Spamhaus refuses queries that come through a public resolver (Google, Cloudflare, Quad9 and the like) or that pass its free volume; those answers show as "could not check", never as a listing. Use a resolver of your own, or a free Spamhaus DQS key in onboard.ini {dqs}.',
  'notify.checked': 'Checked the sending addresses',
  'notify.muted': 'Muted {address} on {list}',
  'notify.unmuted': 'Unmuted {address} on {list}',
} as const)

registerCatalog('admin-blocklists', 'fr-CA', () => import('./blocklists.fr-CA.ts'))
