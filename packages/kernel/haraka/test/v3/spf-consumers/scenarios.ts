import type { Zone } from '../../../../../../conformance/outbound/fake-dns.ts'

// net-utils treats the documentation ranges as private, and the SPF check skips private clients
export const GOOD_IP = '93.184.216.34'
export const OTHER_IP = '1.1.1.1'

export const zone = {
  'sender.com': { TXT: [`v=spf1 ip4:${GOOD_IP} -all`] },
  'soft.com': { TXT: ['v=spf1 ~all'] },
  'neutral.com': { TXT: ['v=spf1 ?all'] },
  'broken.com': { TXT: ['v=spf1 bogus -all'] },
  'flaky.com': { fail: { code: 'DNS_SERVFAIL' as const } },
  'paypal.com': { TXT: [`v=spf1 ip4:${GOOD_IP} -all`] },
} satisfies Zone

export interface Scenario {
  name: string
  from: string
  ip?: string
  helo?: string
  headerFrom?: string
  /** the From: names a phish target the envelope domain only matches when SPF passes */
  brand?: boolean
  /** haraka-plugin-spf's word for the check that the From identity gets */
  v3Result: string
}

export const scenarios: Scenario[] = [
  { name: 'pass', from: 'bob@sender.com', v3Result: 'Pass' },
  { name: 'fail', from: 'bob@sender.com', ip: OTHER_IP, v3Result: 'Fail' },
  { name: 'softfail', from: 'bob@soft.com', v3Result: 'SoftFail' },
  { name: 'neutral', from: 'bob@neutral.com', v3Result: 'Neutral' },
  { name: 'none', from: 'bob@nospf.com', v3Result: 'None' },
  { name: 'permerror', from: 'bob@broken.com', v3Result: 'PermError' },
  { name: 'temperror', from: 'bob@flaky.com', v3Result: 'TempError' },
  { name: 'null sender: HELO softfail', from: '', helo: 'soft.com', v3Result: 'SoftFail' },
  {
    name: 'brand in From: with an SPF-passing envelope domain of the brand',
    from: 'bounce@paypal.com',
    headerFrom: '"PayPal Support" <alerts@mailer.net>',
    brand: true,
    v3Result: 'Pass',
  },
  {
    name: 'brand in From: with an envelope domain of the brand that fails SPF',
    from: 'bounce@paypal.com',
    ip: OTHER_IP,
    headerFrom: '"PayPal Support" <alerts@mailer.net>',
    brand: true,
    v3Result: 'Fail',
  },
]

export interface Observed {
  /** the spf entry in the transaction store, and what the session store holds for spf */
  spf: Record<string, unknown> | undefined
  sessionSpf: Record<string, unknown> | undefined
  karma: { score: unknown; awards: unknown }
  knownSenders: Record<string, unknown> | undefined
  phish: 'pass' | 'fail' | undefined
}
