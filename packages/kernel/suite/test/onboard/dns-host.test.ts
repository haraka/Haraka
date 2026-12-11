import assert from 'node:assert/strict'
import { test } from 'node:test'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { detectDnsHost, dnsHostOf } from '../../src/onboard/index.ts'

const soa = (nsname: string) => ({ nsname, hostmaster: 'hostmaster.example', serial: 1, minttl: 300 })

test('name servers map to the DNS host', () => {
  const table: [string, string | null][] = [
    ['ns-1536.awsdns-00.co.uk', 'route53'],
    ['ns-12.awsdns-01.com.', 'route53'],
    ['Art.NS.Cloudflare.com', 'cloudflare'],
    ['ns1.digitalocean.com', 'digitalocean'],
    ['ns-cloud-a1.googledomains.com', 'google'],
    ['ns1-03.azure-dns.com', 'azure'],
    ['ns45.domaincontrol.com', 'godaddy'],
    ['dns1.registrar-servers.com', 'namecheap'],
    ['ns-185-a.gandi.net', 'gandi'],
    ['dns12.ovh.net', 'ovh'],
    ['hydrogen.ns.hetzner.com', 'hetzner'],
    ['robotns3.second-ns.com', 'hetzner'],
    ['curitiba.ns.porkbun.com', 'porkbun'],
    ['ns1.linode.com', 'linode'],
    ['ns1.vultr.com', 'vultr'],
    ['ns1.dnsimple.com', 'dnsimple'],
    ['ns1.messagingengine.com', 'fastmail'],
    ['ns1046.ui-dns.de', 'ionos'],
    ['ns1.he.net', 'he'],
    ['ns1.example.net', null],
    ['awsdns-1.com.evil.test', null],
    ['ns.cloudflare.com.evil.test', null],
  ]
  for (const [ns, id] of table) assert.equal(dnsHostOf([ns])?.id ?? null, id, ns)
})

test('the SOA primary decides; then the first name server a host is known for', () => {
  assert.equal(dnsHostOf(['ns-12.awsdns-01.com', 'art.ns.cloudflare.com'])?.id, 'route53')
  assert.equal(dnsHostOf(['ns1.example.net', 'art.ns.cloudflare.com'])?.id, 'cloudflare')
  assert.equal(dnsHostOf([]), null)
})

test('detection walks up to the zone apex and reads its SOA and NS', async () => {
  const dns = zoneResolver({
    'example.com': { SOA: [soa('ns-12.awsdns-01.com')], NS: ['ns-12.awsdns-01.com.', 'ns-900.awsdns-40.net'] },
    'mail.example.com': { A: ['192.0.2.1'] },
  })
  const host = await detectDnsHost('Sub.Mail.example.com', dns)
  assert.equal(host.zone, 'example.com')
  assert.deepEqual(host.nameservers, ['ns-12.awsdns-01.com', 'ns-900.awsdns-40.net'])
  assert.equal(host.provider?.id, 'route53')
  assert.equal(host.provider?.name, 'Amazon Route 53')
  assert.equal(host.provider?.publish, true)
  assert.match(host.provider?.docs ?? '', /^https:\/\//)
  assert.deepEqual(dns.queries.slice(0, 3), ['SOA sub.mail.example.com', 'SOA mail.example.com', 'SOA example.com'])
})

test('a host without an API is named, with its instructions, and cannot publish', async () => {
  const dns = zoneResolver({ 'example.org': { SOA: [soa('ns1.example-dns.test')], NS: ['ns45.domaincontrol.com'] } })
  const host = await detectDnsHost('example.org', dns)
  assert.equal(host.provider?.id, 'godaddy')
  assert.equal(host.provider?.publish, false)
})

test('unknown hosts, and no zone below the public suffix', async () => {
  const unknown = await detectDnsHost(
    'example.net',
    zoneResolver({ 'example.net': { SOA: [soa('ns1.example.net')], NS: [] } }),
  )
  assert.deepEqual(unknown, { zone: 'example.net', primary: 'ns1.example.net', nameservers: [], provider: null })
  // the public suffix's own SOA (co.uk) is not the domain's zone: an unregistered domain has none
  const dns = zoneResolver({ 'co.uk': { SOA: [soa('dns1.nic.uk')] } })
  assert.deepEqual(await detectDnsHost('nothing.co.uk', dns), {
    zone: null,
    primary: null,
    nameservers: [],
    provider: null,
  })
  assert.deepEqual(dns.queries, ['SOA nothing.co.uk'])
})

test('a failed lookup is an error, not a guess', async () => {
  const dns = zoneResolver({ 'example.com': { fail: { code: 'DNS_SERVFAIL' } } })
  await assert.rejects(detectDnsHost('example.com', dns), /DNS_SERVFAIL/)
})
