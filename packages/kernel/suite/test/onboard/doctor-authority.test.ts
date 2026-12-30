import assert from 'node:assert/strict'
import { Resolver } from 'node:dns/promises'
import { after, before, describe, test } from 'node:test'
import { addressList } from 'haraka/core/public-net'
import type { RData } from 'haraka/outbound'
import { type DnsServer, type ServedName, startDnsServer } from '../../../../../conformance/outbound/dns-server.ts'
import { type Zone, zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  authoritativeOnly,
  type DnsRecord,
  type DoctorReport,
  domainRecords,
  findAuthority,
  runDoctor,
} from '../../src/onboard/index.ts'
import { systemResolver } from 'haraka'
import { client, onboardConfig } from './support.ts'

const DOMAIN = 'example.test'
const all = domainRecords({
  domain: DOMAIN,
  me: 'mail.example.test',
  config: onboardConfig({ main: { ipv4: '192.0.2.1' }, dmarc: { policy: 'quarantine' } }),
  client: client(),
  dkim: [
    {
      domain: DOMAIN,
      selector: 's1',
      algorithm: 'ed25519-sha256',
      state: 'active',
      createdAt: 0,
      publicKey: 'MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=',
    },
  ],
})
const pick = (id: string) => all.find((r) => r.id === id) as DnsRecord
const [spf, dkim, dmarc, tlsRpt] = [pick('spf'), pick('dkim:s1'), pick('dmarc'), pick('tls-rpt')]
const records = [spf, dkim, dmarc, tlsRpt]
const loopback = addressList(['127.0.0.0/8'])

const txt = (...values: string[]): RData[] => values.map((text) => ({ type: 'TXT', text }))
/** The zone as its authoritative servers serve it: TLS-RPT was never published. Route 53's SOA TTL is 900 s. */
const served: Record<string, ServedName> = {
  [DOMAIN]: {
    ttl: 900,
    records: [
      { type: 'SOA', nsname: 'ns1.example.test', hostmaster: 'hostmaster.example.test', serial: 2, minttl: 86400 },
      { type: 'NS', name: 'ns1.example.test' },
      ...txt(spf.value),
    ],
  },
  [dkim.name]: { records: txt(dkim.value) },
  [dmarc.name]: { records: txt(dmarc.value) },
}
/** What the server's recursive resolver answers: the zone and its name server, and the cached "no record" answers. */
const stale: Zone = {
  [DOMAIN]: {
    SOA: [{ nsname: 'ns1.example.test', hostmaster: 'hostmaster.example.test', serial: 1, minttl: 86400 }],
    NS: ['ns1.example.test'],
  },
  'ns1.example.test': { A: ['127.0.0.1'] },
  [dmarc.name]: { TXT: [dmarc.value] },
}
const expired: Zone = { ...stale, [DOMAIN]: { ...stale[DOMAIN], TXT: [spf.value] }, [dkim.name]: { TXT: [dkim.value] } }

const inputs = { domain: DOMAIN, records, mxHosts: [], addresses: [], mtaStsPolicy: null }
const statuses = (r: DoctorReport) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]))

describe('doctor: the authoritative check', () => {
  let ns: DnsServer
  before(async () => {
    ns = await startDnsServer(served)
  })
  after(() => ns.close())

  test('published records a stale resolver cache still hides are right and propagating, then visible once the cache expires', async () => {
    const dns = zoneResolver(stale)
    const authority = findAuthority(dns, { port: ns.port, allow: loopback })
    const report = await runDoctor(inputs, { dns, authority })
    assert.deepEqual(statuses(report), { spf: 'ok', 'dkim:s1': 'ok', dmarc: 'ok', 'tls-rpt': 'missing' })
    assert.equal(report.ok, true)
    assert.equal(report.negativeTtl, 900)
    const hidden = report.checks.find((c) => c.id === 'spf')
    assert.equal(hidden?.fix, undefined)
    assert.equal(hidden?.visible, false)
    assert.deepEqual(hidden?.propagation, { minutes: 5 })
    assert.equal(report.checks.find((c) => c.id === 'dmarc')?.visible, true)
    // a DKIM key on its way through the caches is not a DMARC-before-DKIM problem
    assert.equal(
      report.checks.some((c) => c.id === 'dmarc-dkim'),
      false,
    )

    dns.set(expired)
    const later = await runDoctor(inputs, { dns, authority })
    assert.deepEqual(statuses(later), { spf: 'ok', 'dkim:s1': 'ok', dmarc: 'ok', 'tls-rpt': 'missing' })
    assert.equal(later.negativeTtl, undefined)
    assert.equal(later.checks.find((c) => c.id === 'spf')?.visible, true)
    assert.equal(later.checks.find((c) => c.id === 'spf')?.propagation, undefined)
  })

  test('nothing is asked when resolvers show every record', async () => {
    const dns = zoneResolver({ ...expired, [tlsRpt.name]: { TXT: [tlsRpt.value] } })
    const before = ns.queries.length
    const report = await runDoctor(inputs, { dns, authority: findAuthority(dns, { port: ns.port, allow: loopback }) })
    assert.equal(report.ok, true)
    assert.equal(ns.queries.length, before)
  })

  test('falls back to TCP when the UDP answer is truncated', async () => {
    const tcp = await startDnsServer(served, { truncateUdp: true })
    try {
      const dns = zoneResolver(stale)
      const report = await runDoctor(inputs, {
        dns,
        authority: findAuthority(dns, { port: tcp.port, allow: loopback }),
      })
      assert.equal(statuses(report).spf, 'ok')
      assert.equal(report.checks.find((c) => c.id === 'spf')?.visible, false)
    } finally {
      await tcp.close()
    }
  })

  test('name servers at non-public addresses are not asked', async () => {
    const dns = zoneResolver(stale)
    const before = ns.queries.length
    const report = await runDoctor(inputs, { dns, authority: findAuthority(dns, { port: ns.port }) })
    assert.equal(statuses(report).spf, 'missing')
    assert.equal(ns.queries.length, before)
  })

  test('an unreachable name server leaves the resolver result as it is', async () => {
    const silent = await startDnsServer(served, { silent: true })
    try {
      const dns = zoneResolver({ ...stale, 'ns1.example.test': { A: ['127.0.0.1', '127.0.0.2'] } })
      const authority = findAuthority(dns, { port: silent.port, allow: loopback, timeoutMs: 50 })
      const report = await runDoctor(inputs, { dns, authority })
      assert.equal(statuses(report).spf, 'missing')
      // the caller giving up stops the walk through the name servers too
      const slow = findAuthority(dns, { port: silent.port, allow: loopback, timeoutMs: 30_000 })
      const started = Date.now()
      assert.equal(await slow(DOMAIN, AbortSignal.timeout(50)), null)
      assert.ok(Date.now() - started < 5000)
    } finally {
      await silent.close()
    }
  })

  test('the wait is the lower of the SOA TTL and its MINIMUM field', async () => {
    const soa = { ...(served[DOMAIN]?.records?.[0] as RData & { type: 'SOA' }), minttl: 300 }
    const short = await startDnsServer({ [DOMAIN]: { ttl: 900, records: [soa] } })
    try {
      const authority = await findAuthority(zoneResolver(stale), { port: short.port, allow: loopback })(DOMAIN)
      assert.equal(authority?.negativeTtl, 300)
    } finally {
      await short.close()
    }
  })

  test('a re-check through the server resolver asks again: no negative answer is cached in the process', async () => {
    // the server's negative answers carry the zone's SOA, so a caching resolver would keep them (RFC 2308 §5)
    const zone: Record<string, ServedName> = { [DOMAIN]: { ttl: 900, records: served[DOMAIN]?.records?.slice(0, 2) } }
    const server = await startDnsServer(zone)
    try {
      const resolver = new Resolver({ timeout: 2000, tries: 1 })
      resolver.setServers([`127.0.0.1:${server.port}`])
      const dns = systemResolver(resolver)
      const only = { ...inputs, records: [spf] }
      assert.equal(statuses(await runDoctor(only, { dns })).spf, 'missing')
      zone[DOMAIN] = served[DOMAIN] as ServedName
      assert.equal(statuses(await runDoctor(only, { dns })).spf, 'ok')
    } finally {
      await server.close()
    }
  })

  test('no zone, or a zone without reachable name servers, has no authority', async () => {
    assert.equal(await findAuthority(zoneResolver({}), { allow: loopback })(DOMAIN), null)
    const noAddress = zoneResolver({ ...stale, 'ns1.example.test': {} })
    assert.equal(await findAuthority(noAddress, { allow: loopback })(DOMAIN), null)
    const failing = zoneResolver({ ...stale, 'ns1.example.test': { fail: { code: 'DNS_SERVFAIL' } } })
    assert.equal(await findAuthority(failing, { allow: loopback })(DOMAIN), null)
  })

  test('authoritativeOnly answers names in the zone and refuses the rest', async () => {
    const only = authoritativeOnly({ zone: DOMAIN, negativeTtl: 900, dns: zoneResolver(expired) })
    assert.deepEqual((await only.resolve(`${DOMAIN}.`, 'TXT')).records, [spf.value])
    assert.deepEqual((await only.resolve(dkim.name, 'TXT')).records, [dkim.value])
    await assert.rejects(only.resolve('mail.other.test', 'A'), { code: 'DNS_REFUSED', temporary: false })
    await assert.rejects(only.resolve('badexample.test', 'A'), { code: 'DNS_REFUSED' })
  })
})
