import assert from 'node:assert/strict'
import { test } from 'node:test'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { meaningTexts } from '../../src/onboard/dnsbl.ts'
import {
  DEFAULT_DNSBLS,
  type Dnsbl,
  dnsblQueryName,
  listsFor,
  lookupDnsbl,
  MAX_SENDING_ADDRESSES,
  parseDnsbls,
  sendingAddresses,
} from '../../src/onboard/index.ts'

const list = (zone: string): Dnsbl => DEFAULT_DNSBLS.find((l) => l.zone === zone) as Dnsbl
const ZEN = list('zen.spamhaus.org')
const MAILSPIKE = list('rep.mailspike.net')

test('only single public addresses are checked: ranges, names, private, loopback, link-local, documentation and CGNAT are skipped', () => {
  const picked = sendingAddresses([
    '8.8.8.8',
    '1.1.1.0/24',
    '2a00:1450:4001:80b::200e/64',
    'mail.example.com',
    '10.1.2.3',
    '192.168.1.1',
    '172.16.0.9',
    '127.0.0.1',
    '169.254.1.1',
    '192.0.2.1',
    '198.51.100.7',
    '203.0.113.9',
    '100.64.0.1',
    '::1',
    'fe80::1',
    'fd00::1',
    '2001:db8::1',
    '2A00:1450:4001:80B::200E',
  ])
  assert.deepEqual(picked.addresses, ['8.8.8.8', '2a00:1450:4001:80b::200e'])
  assert.equal(picked.more, 0)
  assert.deepEqual(
    picked.skipped.map((s) => `${s.value}: ${s.reason}`),
    [
      '1.1.1.0/24: range',
      '2a00:1450:4001:80b::200e/64: range',
      'mail.example.com: not an address',
      '10.1.2.3: not public',
      '192.168.1.1: not public',
      '172.16.0.9: not public',
      '127.0.0.1: not public',
      '169.254.1.1: not public',
      '192.0.2.1: not public',
      '198.51.100.7: not public',
      '203.0.113.9: not public',
      '100.64.0.1: not public',
      '::1: not public',
      'fe80::1: not public',
      'fd00::1: not public',
      '2001:db8::1: not public',
    ],
  )
})

test('the same address written twice is checked once, an IPv4-mapped one as IPv4, and at most 32 are checked', () => {
  assert.deepEqual(
    sendingAddresses(['8.8.8.8', '::ffff:8.8.8.8', '2a00:1450::1', '2a00:1450:0:0::1', '2a00:1450::1']).addresses,
    ['8.8.8.8', '2a00:1450::1'],
  )
  const many = Array.from({ length: 40 }, (_, i) => `9.9.9.${i + 1}`)
  const picked = sendingAddresses(many)
  assert.equal(MAX_SENDING_ADDRESSES, 32)
  assert.deepEqual(picked.addresses, many.slice(0, 32))
  assert.equal(picked.more, 8)
  assert.deepEqual(sendingAddresses([]), { addresses: [], skipped: [], more: 0 })
})

test('query names: reversed octets, or the 32 reversed nibbles of an IPv6 address, under the zone', () => {
  assert.equal(dnsblQueryName('192.0.2.99', 'zen.spamhaus.org'), '99.2.0.192.zen.spamhaus.org')
  assert.equal(
    dnsblQueryName('2001:db8::1', 'zen.spamhaus.org'),
    '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.zen.spamhaus.org',
  )
})

test('IPv6 addresses go only to the lists that answer for IPv6', () => {
  const zones = (a: string) => listsFor(a, DEFAULT_DNSBLS).map((l) => l.zone)
  assert.deepEqual(zones('8.8.8.8'), [
    'zen.spamhaus.org',
    'rep.mailspike.net',
    'bl.spameatingmonkey.net',
    'bip.virusfree.cz',
    'bl.blocklist.de',
    'bl.spamcop.net',
    'bl.score.senderscore.com',
  ])
  assert.deepEqual(zones('2a00:1450::1'), ['zen.spamhaus.org', 'bl.ipv6.spameatingmonkey.net', 'bip.virusfree.cz'])
})

test('the default lists each carry a delisting page', () => {
  for (const l of DEFAULT_DNSBLS) assert.match(l.delist ?? '', /^https:\/\//, l.zone)
})

test('list entries: a known zone takes its built-in codes; others give their families and codes after colons', () => {
  const { lists, errors } = parseDnsbls([
    'zen.spamhaus.org',
    'Dnsbl.Example.NET',
    'v6.example.net:v6:127.0.0.2-127.0.0.9|127.0.0.20',
    'rep.example.net:v4+v6:127.0.0.10-127.0.0.12:127.0.0.13-127.0.0.20',
    'bl.spamcop.net:v4:127.0.0.3',
    'zen.spamhaus.org',
  ])
  assert.deepEqual(errors, [])
  assert.deepEqual(lists[0], ZEN)
  assert.deepEqual(lists[1], {
    zone: 'dnsbl.example.net',
    ipv4: true,
    ipv6: false,
    listed: [{ first: '127.0.0.2', last: '127.0.0.254', meaning: null }],
    clean: [],
    delist: null,
  })
  assert.deepEqual(lists[2], {
    zone: 'v6.example.net',
    ipv4: false,
    ipv6: true,
    listed: [
      { first: '127.0.0.2', last: '127.0.0.9', meaning: null },
      { first: '127.0.0.20', last: '127.0.0.20', meaning: null },
    ],
    clean: [],
    delist: null,
  })
  assert.deepEqual(lists[3]?.clean, [{ first: '127.0.0.13', last: '127.0.0.20', meaning: null }])
  assert.equal(lists[3]?.ipv6, true)
  // a known zone with its own codes keeps its delisting page
  assert.deepEqual(lists[4]?.listed, [{ first: '127.0.0.3', last: '127.0.0.3', meaning: null }])
  assert.equal(lists[4]?.delist, list('bl.spamcop.net').delist)
  assert.equal(lists.length, 5)
})

test('a malformed list entry is reported and left out', () => {
  const { lists, errors } = parseDnsbls([
    'ok.example.net',
    'not a zone',
    'x.example.net:v5',
    'x.example.net:v4:127.0.0.9-127.0.0.2',
    'x.example.net:v4:10.0.0.2',
    'x.example.net:v4:127.0.0.2:127.0.0.3:more',
    'x.example.net:v4:',
  ])
  assert.deepEqual(
    lists.map((l) => l.zone),
    ['ok.example.net'],
  )
  assert.equal(errors.length, 6)
  assert.match(errors[1] as string, /x\.example\.net:v5/)
})

const lookup = (answers: Record<string, unknown>, l: Dnsbl, address = '192.0.2.99', dqsKey?: string) => {
  const dns = zoneResolver(answers as never)
  return {
    dns,
    verdict: lookupDnsbl(
      address,
      l,
      { dns, timeoutMs: 1000, ...(dqsKey ? { dqsKey } : {}) },
      new AbortController().signal,
    ),
  }
}

test('Spamhaus ZEN: each listing code with its meaning; NXDOMAIN is clean', async () => {
  const name = '99.2.0.192.zen.spamhaus.org'
  assert.deepEqual(await lookup({ [name]: { A: ['127.0.0.2', '127.0.0.10'] } }, ZEN).verdict, {
    status: 'listed',
    answers: ['127.0.0.2', '127.0.0.10'],
    meanings: [
      'SBL: a spam source or spam operation',
      'PBL: an end-user address range that should not send mail directly',
    ],
  })
  assert.deepEqual(await lookup({}, ZEN).verdict, { status: 'clean' })
})

test('the meaning of each answer as a message code, null where the list says nothing', () => {
  assert.deepEqual(meaningTexts(ZEN, ['127.0.0.2', '127.0.0.10']), [
    { code: 'dnsbl.meaning.spamhaus-sbl', params: {} },
    { code: 'dnsbl.meaning.spamhaus-pbl', params: {} },
  ])
  assert.deepEqual(meaningTexts(list('bl.blocklist.de'), ['127.0.0.9']), [null])
  assert.deepEqual(meaningTexts(undefined, ['127.0.0.2']), [null])
})

test('each answer has its own meaning, or null on a list that gives none', async () => {
  const name = '99.2.0.192.zen.spamhaus.org'
  const xbl = await lookup({ [name]: { A: ['127.0.0.4', '127.0.0.5'] } }, ZEN).verdict
  assert.deepEqual((xbl as { meanings: unknown }).meanings, [
    'XBL: an exploited host (malware, botnet, open proxy)',
    'XBL: an exploited host (malware, botnet, open proxy)',
  ])
  const bde = await lookup({ '99.2.0.192.bl.blocklist.de': { A: ['127.0.0.9'] } }, list('bl.blocklist.de')).verdict
  assert.deepEqual(bde, { status: 'listed', answers: ['127.0.0.9'], meanings: [null] })
})

test('Spamhaus refusals (127.255.255.x) are "could not check", never listed, and say why', async () => {
  const name = '99.2.0.192.zen.spamhaus.org'
  const open = await lookup({ [name]: { A: ['127.255.255.254'] } }, ZEN).verdict
  assert.equal(open.status, 'unknown')
  assert.match((open as { reason: string }).reason, /public or open resolver/)
  const limit = await lookup({ [name]: { A: ['127.255.255.255'] } }, ZEN).verdict
  assert.match((limit as { reason: string }).reason, /too many queries/)
  // a refusal next to a listing code is still a refusal
  assert.equal((await lookup({ [name]: { A: ['127.0.0.2', '127.255.255.254'] } }, ZEN).verdict).status, 'unknown')
  const other = await lookup({ '99.2.0.192.bl.spamcop.net': { A: ['127.255.255.255'] } }, list('bl.spamcop.net'))
    .verdict
  assert.deepEqual(other, {
    status: 'unknown',
    reason: 'the list refused the query (127.255.255.255)',
    text: { code: 'dnsbl.unchecked.refused', params: { answer: '127.255.255.255' } },
  })
  assert.deepEqual((open as { text: unknown }).text, { code: 'dnsbl.unchecked.refused-open-resolver', params: {} })
  assert.deepEqual((limit as { text: unknown }).text, { code: 'dnsbl.unchecked.refused-too-many', params: {} })
})

test('Mailspike is a reputation list: only its bad levels count as listed, its neutral and good levels are clean', async () => {
  const name = '99.2.0.192.rep.mailspike.net'
  for (const [code, status] of [
    ['127.0.0.10', 'listed'],
    ['127.0.0.11', 'listed'],
    ['127.0.0.12', 'listed'],
    ['127.0.0.13', 'clean'],
    ['127.0.0.17', 'clean'],
    ['127.0.0.20', 'clean'],
    ['127.0.0.21', 'unknown'],
  ] as const)
    assert.equal((await lookup({ [name]: { A: [code] } }, MAILSPIKE).verdict).status, status, code)
})

test('odd answers, empty answers, timeouts and SERVFAIL are "could not check"', async () => {
  const name = '99.2.0.192.zen.spamhaus.org'
  assert.deepEqual(await lookup({ [name]: { A: ['198.51.100.1'] } }, ZEN).verdict, {
    status: 'unknown',
    reason: 'an unexpected answer: 198.51.100.1',
    text: { code: 'dnsbl.unchecked.unexpected', params: { answers: '198.51.100.1' } },
  })
  assert.deepEqual(await lookup({ [name]: { A: ['127.0.0.1'] } }, ZEN).verdict, {
    status: 'unknown',
    reason: 'an unexpected answer: 127.0.0.1',
    text: { code: 'dnsbl.unchecked.unexpected', params: { answers: '127.0.0.1' } },
  })
  assert.deepEqual(await lookup({ [name]: { TXT: ['x'] } }, ZEN).verdict, {
    status: 'unknown',
    reason: 'an empty answer',
    text: { code: 'dnsbl.unchecked.empty', params: {} },
  })
  assert.deepEqual(await lookup({ [name]: { fail: { code: 'DNS_TIMEOUT' } } }, ZEN).verdict, {
    status: 'unknown',
    reason: 'no answer in time',
    text: { code: 'dnsbl.unchecked.timeout', params: {} },
  })
  assert.deepEqual(await lookup({ [name]: { fail: { code: 'DNS_SERVFAIL' } } }, ZEN).verdict, {
    status: 'unknown',
    reason: "the list's name servers failed (SERVFAIL)",
    text: { code: 'dnsbl.unchecked.servfail', params: {} },
  })
})

test('a refusing resolver is "could not check", with its own code', async () => {
  const verdict = await lookup({ '99.2.0.192.zen.spamhaus.org': { fail: { code: 'DNS_REFUSED' } } }, ZEN).verdict
  assert.deepEqual(verdict, {
    status: 'unknown',
    reason: 'the resolver refused the query',
    text: { code: 'dnsbl.unchecked.resolver-refused', params: {} },
  })
})

test('a lookup that outlives the timeout is "could not check"', async () => {
  const slow = {
    resolve: (_name: string, _type: string, signal?: AbortSignal) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
  }
  const verdict = await lookupDnsbl(
    '192.0.2.99',
    ZEN,
    { dns: slow as never, timeoutMs: 10 },
    new AbortController().signal,
  )
  assert.deepEqual(verdict, {
    status: 'unknown',
    reason: 'no answer in time',
    text: { code: 'dnsbl.unchecked.timeout', params: {} },
  })
})

test('with a Spamhaus DQS key, ZEN is asked at <key>.zen.dq.spamhaus.net; other lists are not', async () => {
  const z = lookup({ '99.2.0.192.k3y.zen.dq.spamhaus.net': { A: ['127.0.0.4'] } }, ZEN, '192.0.2.99', 'k3y')
  assert.equal((await z.verdict).status, 'listed')
  assert.deepEqual(z.dns.queries, ['A 99.2.0.192.k3y.zen.dq.spamhaus.net'])
  const s = lookup({}, list('bl.spamcop.net'), '192.0.2.99', 'k3y')
  await s.verdict
  assert.deepEqual(s.dns.queries, ['A 99.2.0.192.bl.spamcop.net'])
})

test('a failure message never shows the DQS key', async () => {
  const failing = {
    resolve: async (name: string) => {
      throw new Error(`FORMERR for ${name}`)
    },
  }
  const verdict = await lookupDnsbl(
    '192.0.2.99',
    ZEN,
    { dns: failing as never, timeoutMs: 1000, dqsKey: 'k3y' },
    new AbortController().signal,
  )
  assert.deepEqual(verdict, {
    status: 'unknown',
    reason: 'the lookup failed: FORMERR for 99.2.0.192.<key>.zen.dq.spamhaus.net',
    text: { code: 'dnsbl.unchecked.failed', params: { detail: 'FORMERR for 99.2.0.192.<key>.zen.dq.spamhaus.net' } },
  })
})

test('a lookup cancelled by its caller is not a verdict', async () => {
  const ac = new AbortController()
  const hanging = {
    resolve: (_n: string, _t: string, signal?: AbortSignal) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
  }
  const pending = lookupDnsbl('192.0.2.99', ZEN, { dns: hanging as never, timeoutMs: 60_000 }, ac.signal)
  ac.abort(new Error('shutting down'))
  await assert.rejects(pending, /shutting down/)
})
