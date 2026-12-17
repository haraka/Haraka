import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { addressList } from 'haraka/core/public-net'
import { findAuthority, selfSignedCertificate } from '#onboard'
import { startDnsServer } from '../../../../../conformance/outbound/dns-server.ts'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { zoneOf } from '../onboard/support.ts'
import { quickstart } from '../../src/bundle/quickstart.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-quickstart-dns-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const SOA = { nsname: 'ns1.example.test', hostmaster: 'hostmaster.example.test', serial: 1, minttl: 900 }
const seams = (over: Partial<Parameters<typeof quickstart>[1]>, out: string[]) => ({
  certificate: (names: readonly string[]) => selfSignedCertificate(names),
  dns: null,
  out: (t: string) => void out.push(t),
  now: () => Date.UTC(2026, 11, 9),
  buildUi: async () => ({ built: [], notices: [] }),
  ...over,
})

test("the check before publishing asks the zone's name servers only, so no resolver caches 'no record'", async () => {
  const ns = await startDnsServer({
    'example.test': {
      ttl: 900,
      records: [
        { type: 'SOA', ...SOA },
        { type: 'MX', priority: 10, exchange: 'mail.example.test' },
      ],
    },
  })
  try {
    // the server's resolver knows the zone and its name server, nothing of the records to publish
    const resolver = zoneResolver({
      'example.test': { SOA: [SOA], NS: ['ns1.example.test'] },
      'ns1.example.test': { A: ['127.0.0.1'] },
    })
    const out: string[] = []
    const result = await quickstart(
      { domain: 'example.test', dir: path.join(tmp, 'a'), ipv4: ['192.0.2.10'], password: 'admin-password-1' },
      seams(
        { dns: resolver, authority: findAuthority(resolver, { port: ns.port, allow: addressList(['127.0.0.0/8']) }) },
        out,
      ),
    )
    const text = out.join('')
    assert.match(text, /ok {6}mx/)
    assert.match(text, /missing spf: No SPF record/)
    assert.equal(result.doctor?.ok, false)
    const asked = resolver.queries.filter((q) => !/^(SOA|NS) example\.test$|^(A|AAAA) ns1\.example\.test$/.test(q))
    assert.deepEqual(asked, [])
    // no PTR (the reverse zone is not the domain's) and no HTTPS fetch of the MTA-STS policy (nothing serves it yet)
    assert.equal(
      result.doctor?.checks.some((c) => c.id.startsWith('ptr:') || c.id === 'mta-sts-policy'),
      false,
    )
  } finally {
    await ns.close()
  }
})

test('without a reachable name server of the zone the check is skipped, not run through the resolver', async () => {
  const resolver = zoneResolver({})
  const out: string[] = []
  const result = await quickstart(
    { domain: 'example.test', dir: path.join(tmp, 'b'), password: 'admin-password-1' },
    seams({ dns: resolver }, out),
  )
  assert.equal(result.doctor, null)
  assert.match(out.join(''), /DNS check skipped: no name server of example\.test's zone answered/)
  assert.deepEqual(
    resolver.queries.filter((q) => !q.startsWith('SOA ')),
    [],
  )
})

test('once every record is published the check passes, dated by the clock', async () => {
  const dir = path.join(tmp, 'c')
  const first = await quickstart(
    { domain: 'example.test', dir, ipv4: ['192.0.2.10'], password: 'admin-password-1' },
    seams({}, []),
  )
  // --force keeps the DKIM key, so the records of the first run are the ones the second asks for
  const published = zoneResolver(zoneOf(first.records))
  const out: string[] = []
  const before = Date.now()
  const result = await quickstart(
    { domain: 'example.test', dir, ipv4: ['192.0.2.10'], password: 'admin-password-1', force: true },
    {
      certificate: (names: readonly string[]) => selfSignedCertificate(names),
      dns: zoneResolver({}),
      authority: async () => ({ zone: 'example.test', negativeTtl: 900, dns: published }),
      out: (t: string) => void out.push(t),
      buildUi: async () => ({ built: [], notices: [] }),
    },
  )
  assert.equal(result.doctor?.ok, true)
  assert.match(out.join(''), /\nAll required records are in place\.\n$/)
  assert.ok(Date.parse(result.doctor?.checkedAt as string) >= before - 1000)
})
