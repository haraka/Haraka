import { isIP } from 'node:net'
import { type Cancellable, type DnsResolver, HarakaError } from 'haraka/core'
import { isPublicAddress, unmapIpv4 } from 'haraka/core/public-net'
import type { OnboardText } from '#admin-ui/onboard-text'
import { reverseName } from './doctor.ts'
import { english, say } from './text.ts'

/**
 * # DNS blocklists of the server's own sending addresses
 *
 * The default lists are the IP blocklists rspamd enables by default and SpamAssassin uses, without the welcome lists
 * and the URI, domain, email and hash lists. Which answers mean "listed" comes from rspamd's conf/modules.d/rbl.conf
 * (`returncodes`) and SpamAssassin's rules/20_dnsbl_tests.cf (both Apache-2.0), and Mailspike's level table
 * (mailspike.io/ip_verify/usage); a list neither names codes for counts any 127.0.0.2–254 answer.
 */

/** Answers from `first` to `last` (IPv4 order), and what they mean on that list. */
export interface DnsblCodes {
  readonly first: string
  readonly last: string
  readonly meaning: OnboardText | null
}

export interface Dnsbl {
  /** The zone asked, and the list's name on the page and in mail. */
  readonly zone: string
  readonly ipv4: boolean
  readonly ipv6: boolean
  readonly listed: readonly DnsblCodes[]
  /** Answers that mean "not listed": the neutral and good levels of a reputation list. */
  readonly clean: readonly DnsblCodes[]
  /** Where an operator asks for removal. */
  readonly delist: string | null
}

export type DnsblVerdict =
  | {
      readonly status: 'listed'
      readonly answers: readonly string[]
      /** What each answer means, where the list says. */
      readonly meanings: readonly (string | null)[]
    }
  | { readonly status: 'clean' }
  | { readonly status: 'unknown'; readonly reason: string; readonly text: OnboardText }

const code = (first: string, last: string = first, meaning: OnboardText | null = null): DnsblCodes => ({
  first,
  last,
  meaning,
})
const ANY_LISTED = [code('127.0.0.2', '127.0.0.254')]

const SPAMHAUS = 'zen.spamhaus.org'

export const DEFAULT_DNSBLS: readonly Dnsbl[] = [
  {
    zone: SPAMHAUS,
    ipv4: true,
    ipv6: true,
    listed: [
      code('127.0.0.2', '127.0.0.2', say('dnsbl.meaning.spamhaus-sbl')),
      code('127.0.0.3', '127.0.0.3', say('dnsbl.meaning.spamhaus-css')),
      code('127.0.0.4', '127.0.0.7', say('dnsbl.meaning.spamhaus-xbl')),
      code('127.0.0.9', '127.0.0.9', say('dnsbl.meaning.spamhaus-drop')),
      code('127.0.0.10', '127.0.0.11', say('dnsbl.meaning.spamhaus-pbl')),
    ],
    clean: [],
    delist: 'https://check.spamhaus.org/',
  },
  {
    zone: 'rep.mailspike.net',
    ipv4: true,
    ipv6: false,
    listed: [
      code('127.0.0.10', '127.0.0.10', say('dnsbl.meaning.mailspike-l5')),
      code('127.0.0.11', '127.0.0.11', say('dnsbl.meaning.mailspike-l4')),
      code('127.0.0.12', '127.0.0.12', say('dnsbl.meaning.mailspike-l3')),
    ],
    clean: [code('127.0.0.13', '127.0.0.20')],
    delist: 'https://mailspike.io/ip_verify',
  },
  {
    zone: 'bl.spameatingmonkey.net',
    ipv4: true,
    ipv6: false,
    listed: ANY_LISTED,
    clean: [],
    delist: 'https://spameatingmonkey.com/',
  },
  {
    zone: 'bl.ipv6.spameatingmonkey.net',
    ipv4: false,
    ipv6: true,
    listed: ANY_LISTED,
    clean: [],
    delist: 'https://spameatingmonkey.com/',
  },
  {
    zone: 'bip.virusfree.cz',
    ipv4: true,
    ipv6: true,
    listed: [code('127.0.0.2', '127.0.0.2', say('dnsbl.meaning.virusfree-botnet'))],
    clean: [],
    delist: 'https://www.virusfree.cz/en/help',
  },
  {
    zone: 'bl.blocklist.de',
    ipv4: true,
    ipv6: false,
    listed: ANY_LISTED,
    clean: [],
    delist: 'https://www.blocklist.de/en/delist.html',
  },
  {
    zone: 'bl.spamcop.net',
    ipv4: true,
    ipv6: false,
    listed: [code('127.0.0.2', '127.0.0.2', say('dnsbl.meaning.spamcop'))],
    clean: [],
    delist: 'https://www.spamcop.net/bl.shtml',
  },
  {
    zone: 'bl.score.senderscore.com',
    ipv4: true,
    ipv6: false,
    listed: [code('127.0.0.1', '127.0.0.255', say('dnsbl.meaning.senderscore'))],
    clean: [],
    delist: 'https://www.senderscore.org/blocklistlookup/',
  },
]

/** More configured addresses than this are not checked: each one costs a query per list every day. */
export const MAX_SENDING_ADDRESSES = 32

export interface SendingAddresses {
  readonly addresses: readonly string[]
  readonly skipped: readonly { readonly value: string; readonly reason: 'range' | 'not an address' | 'not public' }[]
  /** Configured addresses past `MAX_SENDING_ADDRESSES`, not checked. */
  readonly more: number
}

/**
 * The addresses to check among those configured: single public addresses, each once, at most `max`. A range is never
 * expanded: its other addresses may be someone else's.
 */
export function sendingAddresses(configured: readonly string[], max = MAX_SENDING_ADDRESSES): SendingAddresses {
  const addresses: string[] = []
  const skipped: { value: string; reason: SendingAddresses['skipped'][number]['reason'] }[] = []
  const seen = new Set<string>()
  let more = 0
  for (const raw of configured) {
    const value = raw.trim().toLowerCase()
    if (value.includes('/')) skipped.push({ value, reason: 'range' })
    else if (isIP(value) === 0) skipped.push({ value, reason: 'not an address' })
    else if (!isPublicAddress(value)) skipped.push({ value, reason: 'not public' })
    else {
      const address = unmapIpv4(value)
      const key = reverseName(address)
      if (seen.has(key)) continue
      seen.add(key)
      if (addresses.length < max) addresses.push(address)
      else more++
    }
  }
  return { addresses, skipped, more }
}

export const listsFor = (address: string, lists: readonly Dnsbl[]): Dnsbl[] =>
  lists.filter((l) => (isIP(address) === 6 ? l.ipv6 : l.ipv4))

export const dnsblQueryName = (address: string, zone: string): string =>
  `${reverseName(address).replace(/\.(?:in-addr|ip6)\.arpa$/, '')}.${zone}`

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/
const ZONE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

const v4Number = (ip: string): number => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0)
const inCodes = (codes: readonly DnsblCodes[], ip: string): DnsblCodes | undefined => {
  const n = v4Number(ip)
  return codes.find((c) => n >= v4Number(c.first) && n <= v4Number(c.last))
}

function parseCodes(text: string): DnsblCodes[] | null {
  const out: DnsblCodes[] = []
  for (const part of text.split('|')) {
    const [first = '', last = first, extra] = part.split('-')
    if (extra !== undefined || !IPV4.test(first) || !IPV4.test(last) || isIP(first) !== 4 || isIP(last) !== 4)
      return null
    if (!first.startsWith('127.') || !last.startsWith('127.') || v4Number(first) > v4Number(last)) return null
    out.push(code(first, last))
  }
  return out
}

const FAMILIES: Readonly<Record<string, { ipv4: boolean; ipv6: boolean }>> = {
  v4: { ipv4: true, ipv6: false },
  v6: { ipv4: false, ipv6: true },
  'v4+v6': { ipv4: true, ipv6: true },
}

/**
 * `onboard.ini [dnsbl] lists` entries: `<zone>`, or `<zone>:<families>:<listed>[:<clean>]` with families `v4`, `v6`
 * or `v4+v6` and the answers as `|`-separated addresses or `first-last` ranges in 127.0.0.0/8. A default list's
 * zone alone takes its built-in families, codes and delisting page; any other zone alone is IPv4 with
 * 127.0.0.2-127.0.0.254 listed. A repeated zone counts once.
 */
export function parseDnsbls(entries: readonly string[]): { lists: Dnsbl[]; errors: string[] } {
  const lists: Dnsbl[] = []
  const errors: string[] = []
  for (const entry of entries) {
    const [rawZone = '', families, listed, clean, ...rest] = entry.trim().split(':')
    const zone = rawZone.toLowerCase().replace(/\.$/, '')
    const known = DEFAULT_DNSBLS.find((l) => l.zone === zone)
    const bad = (why: string) => errors.push(`${entry}: ${why}`)
    if (!ZONE.test(zone)) {
      bad('not a DNS zone')
      continue
    }
    if (lists.some((l) => l.zone === zone)) continue
    if (families === undefined) {
      lists.push(known ?? { zone, ipv4: true, ipv6: false, listed: ANY_LISTED, clean: [], delist: null })
      continue
    }
    const family = FAMILIES[families]
    const listedCodes = listed === undefined ? ANY_LISTED : parseCodes(listed)
    const cleanCodes = clean === undefined ? [] : parseCodes(clean)
    if (rest.length) bad('too many fields')
    else if (!family) bad('the families are v4, v6 or v4+v6')
    else if (listedCodes === null || cleanCodes === null) bad('answers are 127.x.x.x addresses or first-last ranges')
    else lists.push({ zone, ...family, listed: listedCodes, clean: cleanCodes, delist: known?.delist ?? null })
  }
  return { lists, errors }
}

/** Spamhaus Data Query Service: the same zone under the operator's key, answered for any resolver. */
const queryZone = (list: Dnsbl, dqsKey: string | undefined) =>
  dqsKey && list.zone === SPAMHAUS ? `${dqsKey}.zen.dq.spamhaus.net` : list.zone

/** "Could not tell": the English reason and the message code. */
const unknown = (text: OnboardText): DnsblVerdict => ({ status: 'unknown', reason: english(text), text })

/** Spamhaus' error answers (spamhaus.org/returnc); every list uses 127.255.255.0/24 for refusals. */
const REFUSALS: Readonly<Record<string, OnboardText>> = {
  '127.255.255.252': say('dnsbl.unchecked.refused-misspelt'),
  '127.255.255.254': say('dnsbl.unchecked.refused-open-resolver'),
  '127.255.255.255': say('dnsbl.unchecked.refused-too-many'),
}

function interpret(list: Dnsbl, answers: readonly string[]): DnsblVerdict {
  if (answers.length === 0) return unknown(say('dnsbl.unchecked.empty'))
  const refused = answers.find((a) => a.startsWith('127.255.255.'))
  if (refused !== undefined)
    return unknown((list.zone === SPAMHAUS && REFUSALS[refused]) || say('dnsbl.unchecked.refused', { answer: refused }))
  const v4 = answers.filter((a) => IPV4.test(a))
  const listed = v4.filter((a) => inCodes(list.listed, a))
  if (listed.length)
    return {
      status: 'listed',
      answers: listed,
      meanings: meaningTexts(list, listed).map((m) => (m ? english(m) : null)),
    }
  const odd = answers.filter((a) => !IPV4.test(a) || !inCodes(list.clean, a))
  if (odd.length) return unknown(say('dnsbl.unchecked.unexpected', { answers: odd.join(', ') }))
  return { status: 'clean' }
}

/** What each listing answer means on `list`, as message codes; null where the list says nothing. */
export const meaningTexts = (list: Dnsbl | undefined, answers: readonly string[]): (OnboardText | null)[] =>
  answers.map((a) => (list ? (inCodes(list.listed, a)?.meaning ?? null) : null))

const FAILURES: Readonly<Record<string, OnboardText>> = {
  DNS_TIMEOUT: say('dnsbl.unchecked.timeout'),
  DNS_SERVFAIL: say('dnsbl.unchecked.servfail'),
  DNS_REFUSED: say('dnsbl.unchecked.resolver-refused'),
}

/** Asks one list about one address. Never "listed" on a failure: that is `unknown`, with the reason. */
export async function lookupDnsbl(
  address: string,
  list: Dnsbl,
  o: { readonly dns: DnsResolver; readonly timeoutMs: number; readonly dqsKey?: string },
  signal: Cancellable,
): Promise<DnsblVerdict> {
  const timeout = AbortSignal.timeout(o.timeoutMs)
  try {
    const answer = await o.dns.resolve(
      dnsblQueryName(address, queryZone(list, o.dqsKey)),
      'A',
      AbortSignal.any([signal as AbortSignal, timeout]),
    )
    return answer.nxdomain ? { status: 'clean' } : interpret(list, answer.records)
  } catch (err) {
    if ((signal as AbortSignal).aborted) throw err
    if (timeout.aborted) return unknown(FAILURES.DNS_TIMEOUT as OnboardText)
    const known = err instanceof HarakaError ? FAILURES[err.code] : undefined
    // a resolver's message may name the query, and with it the DQS key
    const detail = o.dqsKey ? (err as Error).message.replaceAll(o.dqsKey, '<key>') : (err as Error).message
    return unknown(known ?? say('dnsbl.unchecked.failed', { detail }))
  }
}
