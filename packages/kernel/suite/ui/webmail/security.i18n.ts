import { defineNamespace, registerCatalog } from 'haraka/i18n'

/** The sender-authentication badge of the reader. */
export const security = defineNamespace('webmail-security', {
  'title.verified': 'Sender domain verified',
  'title.partial': 'Sender domain partly verified',
  'title.failed': 'Sender domain check failed',
  'title.unknown': 'No result recorded',
  button: 'Sender checks: {state}',
  source: 'Checked by your server when the message arrived.',
  'about.verified': 'The message passed the checks that tie it to the domain in its From address.',
  'about.partial': 'Some checks ran, but not enough to tie the message to the domain in its From address.',
  'about.failed':
    'The domain in the From address failed its DMARC check, so the message may not come from that domain.',
  'about.unknown': 'Your server recorded no SPF, DKIM or DMARC result for this message.',
  scope: 'These results are about the sender domain. They do not mean the message is safe or trustworthy.',
  'method.spf': 'SPF',
  'method.dkim': 'DKIM',
  'method.dmarc': 'DMARC',
  'method.tls': 'Connection',
  'result.pass': 'Pass',
  'result.fail': 'Fail',
  'result.none': 'None found',
  'result.unknown': 'No result recorded',
  'result.domain': '{result} for {domain}',
  'tls.tls': 'Delivered over an encrypted connection between servers (the last hop your server saw).',
  'tls.plain': 'The last connection your server saw was not encrypted.',
  details: 'Details',
  close: 'Close',
} as const)

registerCatalog('webmail-security', 'fr-CA', () => import('./security.fr-CA.ts'))
